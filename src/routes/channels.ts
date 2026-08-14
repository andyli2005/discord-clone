import type { FastifyInstance } from "fastify";
import { db } from "../db/index.js";
import { community, communityMember } from "../db/schema/communities.js";
import { channel, channelMember } from "../db/schema/channels.js";
import { eq, and, ne } from "drizzle-orm";
import { joinRoom, getIO } from "../socket/index.js";
import { pool } from "../db/index.js";
import { getCachedCommunityRole, setCachedCommunityRole, broadcastInvalidation } from "../utils/access-cache.js";

async function getCommunityRole(communityId: string, userId: string) {
  const cached = getCachedCommunityRole(communityId, userId);
  if (cached !== undefined) return cached;

  const [membership] = await db
    .select({ role: communityMember.role })
    .from(communityMember)
    .where(
      and(
        eq(communityMember.communityId, communityId),
        eq(communityMember.userId, userId),
      ),
    );
  const role = membership?.role ?? null;
  setCachedCommunityRole(communityId, userId, role);
  return role;
}

function isAdmin(role: string | null): boolean {
  return role === "owner" || role === "admin";
}

function emitToCommunity(
  communityId: string,
  event: string,
  data: any,
): void {
  getIO().to(`community:${communityId}`).emit(event, data);
}

export async function channelRoutes(app: FastifyInstance) {
  // Create a channel (admin/owner only)
  app.post<{
    Params: { communityId: string };
    Body: { name: string; isPrivate?: boolean };
  }>("/api/communities/:communityId/channels", async (request, reply) => {
    const userId = request.user!.id;
    const { communityId } = request.params;
    const { name, isPrivate } = request.body;

    if (!name || !name.trim()) {
      return reply.code(400).send({ error: "Channel name is required" });
    }

    const role = await getCommunityRole(communityId, userId);
    if (!role) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }
    if (!isAdmin(role)) {
      return reply.code(403).send({ error: "Only administrators can create channels" });
    }

    const [duplicate] = await db
      .select({ id: channel.id })
      .from(channel)
      .where(and(eq(channel.communityId, communityId), eq(channel.name, name.trim())));
    if (duplicate) {
      return reply.code(409).send({ error: "A channel with this name already exists in this community" });
    }

    // Create channel and add initial members atomically
    const { newChannel, privateOwnerId } = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(channel)
        .values({
          communityId,
          name: name.trim(),
          isPrivate: isPrivate ?? false,
        })
        .returning();

      await tx.insert(channelMember).values({
        channelId: created!.id,
        userId,
      });

      let privateOwnerId: string | null = null;
      if (created!.isPrivate) {
        const [comm] = await tx
          .select({ ownerId: community.ownerId })
          .from(community)
          .where(eq(community.id, communityId));
        if (comm && comm.ownerId !== userId) {
          privateOwnerId = comm.ownerId;
          await tx.insert(channelMember).values({
            channelId: created!.id,
            userId: comm.ownerId,
          }).onConflictDoNothing();
        }
      }

      return { newChannel: created!, privateOwnerId };
    });

    // Socket room joins (outside transaction)
    if (newChannel.isPrivate) {
      // Private: join only the creating user (and owner if different)
      joinRoom(userId, `channel:${newChannel.id}`);
      if (privateOwnerId && privateOwnerId !== userId) {
        joinRoom(privateOwnerId, `channel:${newChannel.id}`);
      }
    } else {
      // Public: broadcast join to all community members in one shot
      getIO().in(`community:${communityId}`).socketsJoin(`channel:${newChannel.id}`);
    }

    await emitToCommunity(communityId, "channel:create", newChannel);

    return reply.code(201).send(newChannel);
  });

  // List channels in a community (visible to all community members)
  app.get<{
    Params: { communityId: string };
  }>("/api/communities/:communityId/channels", async (request, reply) => {
    const userId = request.user!.id;
    const { communityId } = request.params;

    const role = await getCommunityRole(communityId, userId);
    if (!role) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    const channels = await db
      .select({
        id: channel.id,
        communityId: channel.communityId,
        name: channel.name,
        isPrivate: channel.isPrivate,
        createdAt: channel.createdAt,
      })
      .from(channel)
      .where(eq(channel.communityId, communityId));

    return reply.send(channels);
  });

  // Join a channel
  app.post<{
    Params: { channelId: string };
  }>("/api/channels/:channelId/join", async (request, reply) => {
    const userId = request.user!.id;
    const { channelId } = request.params;

    // Get the channel
    const [target] = await db
      .select({ id: channel.id, communityId: channel.communityId, isPrivate: channel.isPrivate })
      .from(channel)
      .where(eq(channel.id, channelId));

    if (!target) {
      return reply.code(404).send({ error: "Channel not found" });
    }

    // Must be a community member
    const role = await getCommunityRole(target.communityId, userId);
    if (!role) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    // Check if already a channel member
    const [existing] = await db
      .select({ id: channelMember.id })
      .from(channelMember)
      .where(
        and(
          eq(channelMember.channelId, channelId),
          eq(channelMember.userId, userId),
        ),
      );

    if (existing) {
      return reply.send({ message: "Already a member" });
    }

    // Public channels: anyone can join
    // Private channels: only admins/owners can add members (use the add-member endpoint)
    if (target.isPrivate && !isAdmin(role)) {
      return reply.code(403).send({ error: "You need to be granted access to this private channel" });
    }

    await db.insert(channelMember).values({
      channelId,
      userId,
    });

    joinRoom(userId, `channel:${channelId}`);
    broadcastInvalidation({ subtype: "channel", channelId, userId });
    broadcastInvalidation({ subtype: "channel-members", channelId });

    return reply.code(201).send({ message: "Joined channel" });
  });

  // Update channel visibility (admin/owner only)
  app.patch<{
    Params: { channelId: string };
    Body: { isPrivate?: boolean; name?: string };
  }>("/api/channels/:channelId", async (request, reply) => {
    const userId = request.user!.id;
    const { channelId } = request.params;
    const { isPrivate, name } = request.body;

    if (isPrivate !== undefined && typeof isPrivate !== "boolean") {
      return reply.code(400).send({ error: "isPrivate must be a boolean" });
    }
    if (name !== undefined && !name.trim()) {
      return reply.code(400).send({ error: "Name cannot be empty" });
    }

    const [target] = await db
      .select({ id: channel.id, communityId: channel.communityId, isPrivate: channel.isPrivate })
      .from(channel)
      .where(eq(channel.id, channelId));

    if (!target) {
      return reply.code(404).send({ error: "Channel not found" });
    }

    const role = await getCommunityRole(target.communityId, userId);
    if (!isAdmin(role)) {
      return reply.code(403).send({ error: "Only administrators can update channels" });
    }

    if (name !== undefined) {
      const [duplicate] = await db
        .select({ id: channel.id })
        .from(channel)
        .where(and(eq(channel.communityId, target.communityId), eq(channel.name, name.trim()), ne(channel.id, channelId)));
      if (duplicate) {
        return reply.code(409).send({ error: "A channel with this name already exists in this community" });
      }
    }

    const updates: { isPrivate?: boolean; name?: string } = {};
    if (isPrivate !== undefined) updates.isPrivate = isPrivate;
    if (name !== undefined) updates.name = name.trim();

    const [updated] = await db
      .update(channel)
      .set(updates)
      .where(eq(channel.id, channelId))
      .returning();

    if (isPrivate !== undefined) {
      broadcastInvalidation({ subtype: "channel-room", channelId });
      broadcastInvalidation({ subtype: "channel-members", channelId });
      broadcastInvalidation({ subtype: "community-members", communityId: target.communityId });
    }

    // If channel became private, add owner and current user as members
    if (isPrivate === true && !target.isPrivate) {
      const [comm] = await db
        .select({ ownerId: community.ownerId })
        .from(community)
        .where(eq(community.id, target.communityId));
      for (const uid of [userId, comm?.ownerId].filter(Boolean) as string[]) {
        await db.insert(channelMember).values({
          channelId,
          userId: uid,
        }).onConflictDoNothing();
        joinRoom(uid, `channel:${channelId}`);
      }
    }

    await emitToCommunity(target.communityId, "channel:update", {
      channelId,
      communityId: target.communityId,
      isPrivate: updated!.isPrivate,
      name: updated!.name,
    });

    return reply.send(updated);
  });

  // Delete a channel (admin/owner only)
  app.delete<{
    Params: { channelId: string };
  }>("/api/channels/:channelId", async (request, reply) => {
    const userId = request.user!.id;
    const { channelId } = request.params;

    const [target] = await db.select({ communityId: channel.communityId }).from(channel).where(eq(channel.id, channelId));
    if (!target) return reply.code(404).send({ error: "Channel not found" });

    const role = await getCommunityRole(target.communityId, userId);
    if (!isAdmin(role)) {
      return reply.code(403).send({ error: "Only administrators can delete channels" });
    }

    await db.delete(channel).where(eq(channel.id, channelId));
    broadcastInvalidation({ subtype: "channel-room", channelId });
    broadcastInvalidation({ subtype: "channel-members", channelId });
    await emitToCommunity(target.communityId, "channel:delete", { channelId, communityId: target.communityId });
    return reply.send({ message: "Channel deleted" });
  });

  // Add a member to a channel (admin/owner only, for private channels)
  app.post<{
    Params: { channelId: string };
    Body: { userId: string };
  }>("/api/channels/:channelId/members", async (request, reply) => {
    const currentUserId = request.user!.id;
    const { channelId } = request.params;
    const { userId: targetUserId } = request.body;

    if (!targetUserId) {
      return reply.code(400).send({ error: "userId is required" });
    }

    const [target] = await db
      .select({ communityId: channel.communityId, isPrivate: channel.isPrivate })
      .from(channel)
      .where(eq(channel.id, channelId));

    if (!target) {
      return reply.code(404).send({ error: "Channel not found" });
    }

    // Current user must be admin/owner of the community
    const role = await getCommunityRole(target.communityId, currentUserId);
    if (!isAdmin(role)) {
      return reply.code(403).send({ error: "Only administrators can add members to channels" });
    }

    // Target user must be a community member
    const targetRole = await getCommunityRole(target.communityId, targetUserId);
    if (!targetRole) {
      return reply.code(400).send({ error: "Target user is not a member of this community" });
    }

    // Check if already a channel member
    const [existing] = await db
      .select()
      .from(channelMember)
      .where(
        and(
          eq(channelMember.channelId, channelId),
          eq(channelMember.userId, targetUserId),
        ),
      );

    if (existing) {
      return reply.code(409).send({ error: "User is already a member of this channel" });
    }

    await db.insert(channelMember).values({
      channelId,
      userId: targetUserId,
    });

    joinRoom(targetUserId, `channel:${channelId}`);
    broadcastInvalidation({ subtype: "channel", channelId, userId: targetUserId });
    broadcastInvalidation({ subtype: "channel-members", channelId });
    getIO().to(`channel:${channelId}`).emit("membership:update", { channelId });

    return reply.code(201).send({ message: "Member added to channel" });
  });

  // Get members who can see a channel (with presence)
  app.get<{
    Params: { channelId: string };
    Querystring: { limit?: string; offset?: string };
  }>("/api/channels/:channelId/members", async (request, reply) => {
    const userId = request.user!.id;
    const { channelId } = request.params;

    const [target] = await db
      .select({ communityId: channel.communityId, isPrivate: channel.isPrivate })
      .from(channel)
      .where(eq(channel.id, channelId));

    if (!target) {
      return reply.code(404).send({ error: "Channel not found" });
    }

    // Must be a community member
    const role = await getCommunityRole(target.communityId, userId);
    if (!role) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    const limit = Math.min(Number(request.query.limit) || 50, 200);
    const offset = Number(request.query.offset) || 0;

    // Single SQL query: join member table with user, profile, and presence; sort by
    // presence status in DB (avoids loading all member IDs into memory for large communities)
    const presenceCase = `
      CASE
        WHEN up.connection_count IS NULL OR up.connection_count <= 0 THEN 3
        WHEN up.is_away = true THEN 2
        WHEN up.active_count > 0 THEN 0
        ELSE 1
      END`;
    const presenceLabel = `
      CASE
        WHEN up.connection_count IS NULL OR up.connection_count <= 0 THEN 'offline'
        WHEN up.is_away = true THEN 'away'
        WHEN up.active_count > 0 THEN 'online'
        ELSE 'idle'
      END`;

    const [membersResult, countResult] = await Promise.all([
      target.isPrivate
        ? pool.query<{ userId: string; name: string; username: string | null; avatarUrl: string | null; presence: string }>(
            `SELECT chm.user_id AS "userId", u.name, u.username, p.avatar_url AS "avatarUrl", ${presenceLabel} AS presence
             FROM channel_member chm
             JOIN "user" u ON u.id = chm.user_id
             LEFT JOIN profile p ON p.user_id = chm.user_id
             LEFT JOIN user_presence up ON up.user_id = chm.user_id
             WHERE chm.channel_id = $1
             ORDER BY ${presenceCase}, u.username
             LIMIT $2 OFFSET $3`,
            [channelId, limit, offset],
          )
        : pool.query<{ userId: string; name: string; username: string | null; avatarUrl: string | null; presence: string }>(
            `SELECT cm.user_id AS "userId", u.name, u.username, p.avatar_url AS "avatarUrl", ${presenceLabel} AS presence
             FROM community_member cm
             JOIN "user" u ON u.id = cm.user_id
             LEFT JOIN profile p ON p.user_id = cm.user_id
             LEFT JOIN user_presence up ON up.user_id = cm.user_id
             WHERE cm.community_id = $1
             ORDER BY ${presenceCase}, u.username
             LIMIT $2 OFFSET $3`,
            [target.communityId, limit, offset],
          ),
      target.isPrivate
        ? pool.query<{ total: string }>("SELECT COUNT(*) AS total FROM channel_member WHERE channel_id = $1", [channelId])
        : pool.query<{ total: string }>("SELECT COUNT(*) AS total FROM community_member WHERE community_id = $1", [target.communityId]),
    ]);

    return reply.send({ members: membersResult.rows, total: Number(countResult.rows[0]?.total ?? 0) });
  });
}

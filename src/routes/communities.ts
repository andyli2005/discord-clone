import type { FastifyInstance } from "fastify";
import { db } from "../db/index.js";
import { community, communityMember } from "../db/schema/communities.js";
import { user } from "../db/schema/auth-schema.js";
import { eq, and, count, inArray, ilike, ne, sql, or } from "drizzle-orm";
import { joinRoom, joinRooms, leaveRoom, getIO } from "../socket/index.js";
import { broadcastInvalidation } from "../utils/access-cache.js";
import { channel } from "../db/schema/channels.js";

export async function communityRoutes(app: FastifyInstance) {
  // Create a community
  app.post<{
    Body: { name: string };
  }>("/api/communities", async (request, reply) => {
    const userId = request.user!.id;
    const { name } = request.body;

    if (!name || !name.trim()) {
      return reply.code(400).send({ error: "Community name is required" });
    }

    // Check max 100 communities created by this user
    const [owned] = await db
      .select({ count: count() })
      .from(community)
      .where(eq(community.ownerId, userId));

    if (owned && owned.count >= 100) {
      return reply.code(403).send({ error: "You can create at most 100 communities" });
    }

    const [existing] = await db
      .select({ id: community.id })
      .from(community)
      .where(eq(community.name, name.trim()));
    if (existing) {
      return reply.code(409).send({ error: "A community with this name already exists" });
    }

    const [newCommunity] = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(community)
        .values({ name: name.trim(), ownerId: userId })
        .returning();

      await tx.insert(communityMember).values({
        communityId: created!.id,
        userId,
        role: "owner",
      });

      return [created];
    });

    joinRoom(userId, `community:${newCommunity!.id}`);

    return reply.code(201).send(newCommunity);
  });

  // List all communities. Communities the user is a member of include a non-null `role` field.
  app.get("/api/communities", async (request, reply) => {
    const userId = request.user!.id;

    const results = await db
      .select({
        id: community.id,
        name: community.name,
        ownerId: community.ownerId,
        createdAt: community.createdAt,
        role: communityMember.role,
      })
      .from(community)
      .leftJoin(
        communityMember,
        and(
          eq(communityMember.communityId, community.id),
          eq(communityMember.userId, userId),
        ),
      );

    return reply.send(results);
  });

  // Search communities by name
  app.get<{
    Querystring: { q: string };
  }>("/api/communities/search", async (request, reply) => {
    const userId = request.user!.id;
    const { q } = request.query;
    if (!q || !q.trim()) {
      return reply.code(400).send({ error: "Search query is required" });
    }

    const results = await db
      .select({
        id: community.id,
        name: community.name,
        ownerId: community.ownerId,
      })
      .from(community)
      .where(ilike(community.name, `%${q.trim()}%`))
      .limit(20);

    // Get owner names
    const ownerIds = [...new Set(results.map((r) => r.ownerId))];
    const owners = ownerIds.length > 0
      ? await db.select({ id: user.id, name: user.name, username: user.username }).from(user).where(inArray(user.id, ownerIds))
      : [];
    const ownerMap = new Map(owners.map((o) => [o.id, { name: o.name, username: o.username }]));

    // Check which ones the user is already a member of
    const communityIds = results.map((r) => r.id);
    const memberships = communityIds.length > 0
      ? await db
          .select({ communityId: communityMember.communityId })
          .from(communityMember)
          .where(and(inArray(communityMember.communityId, communityIds), eq(communityMember.userId, userId)))
      : [];
    const joinedSet = new Set(memberships.map((m) => m.communityId));

    return reply.send(results.map((r) => {
      const owner = ownerMap.get(r.ownerId);
      return {
        id: r.id,
        name: r.name,
        ownerName: owner?.name || "Unknown",
        ownerUsername: owner?.username ?? null,
        joined: joinedSet.has(r.id),
      };
    }));
  });

  // Get a single community
  app.get<{
    Params: { id: string };
  }>("/api/communities/:id", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    // Check membership
    const [membership] = await db
      .select()
      .from(communityMember)
      .where(
        and(
          eq(communityMember.communityId, id),
          eq(communityMember.userId, userId),
        ),
      );

    if (!membership) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    const [result] = await db
      .select()
      .from(community)
      .where(eq(community.id, id));

    if (!result) {
      return reply.code(404).send({ error: "Community not found" });
    }

    return reply.send({ ...result, role: membership.role });
  });

  // Join a community
  app.post<{
    Params: { id: string };
  }>("/api/communities/:id/join", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    // Single query: check community exists AND check membership
    const [check] = await db
      .select({ communityId: community.id, memberId: communityMember.id, ownerId: community.ownerId })
      .from(community)
      .leftJoin(
        communityMember,
        and(
          eq(communityMember.communityId, community.id),
          eq(communityMember.userId, userId),
        ),
      )
      .where(eq(community.id, id));

    if (!check) {
      return reply.code(404).send({ error: "Community not found" });
    }
    if (check.memberId) {
      return reply.code(409).send({ error: "Already a member" });
    }

    const [inserted] = await db
      .insert(communityMember)
      .values({ communityId: id, userId, role: "member" })
      .onConflictDoNothing()
      .returning({ id: communityMember.id });

    if (!inserted) {
      return reply.code(409).send({ error: "Already a member" });
    }

    // Edge case: community was abandoned (no owner). First joiner claims it.
    if (!check.ownerId) {
      await db.transaction(async (tx) => {
        const [countRow] = await tx
          .select({ memberCount: count() })
          .from(communityMember)
          .where(eq(communityMember.communityId, id));
        if (Number(countRow?.memberCount ?? 0) === 1) {
          await tx.update(communityMember).set({ role: "owner" })
            .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));
          await tx.update(community).set({ ownerId: userId }).where(eq(community.id, id));
        }
      });
    }

    joinRoom(userId, `community:${id}`);

    // Also join existing public channel rooms so messages are delivered immediately
    const publicChannels = await db
      .select({ id: channel.id })
      .from(channel)
      .where(and(eq(channel.communityId, id), eq(channel.isPrivate, false)));
    if (publicChannels.length > 0) {
      joinRooms(userId, publicChannels.map(ch => `channel:${ch.id}`));
    }

    broadcastInvalidation({ subtype: "community-role", communityId: id, userId });
    broadcastInvalidation({ subtype: "community-members", communityId: id });
    getIO().to(`community:${id}`).emit("membership:update", { communityId: id });
    return reply.code(201).send({ message: "Joined community" });
  });

  // Rename a community (owner only)
  app.patch<{
    Params: { id: string };
    Body: { name: string };
  }>("/api/communities/:id", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;
    const { name } = request.body;

    if (!name || !name.trim()) {
      return reply.code(400).send({ error: "Name is required" });
    }

    const [target] = await db.select({ id: community.id, ownerId: community.ownerId }).from(community).where(eq(community.id, id));
    if (!target) return reply.code(404).send({ error: "Community not found" });
    if (target.ownerId !== userId) {
      return reply.code(403).send({ error: "Only the owner can rename this community" });
    }

    const [updated] = await db
      .update(community)
      .set({ name: name.trim() })
      .where(eq(community.id, id))
      .returning();

    getIO().to(`community:${id}`).emit("community:update", { communityId: id, name: updated!.name });
    return reply.send(updated);
  });

  // Delete a community (owner only)
  app.delete<{
    Params: { id: string };
  }>("/api/communities/:id", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const [target] = await db
      .select({ id: community.id, ownerId: community.ownerId })
      .from(community)
      .where(eq(community.id, id));

    if (!target) return reply.code(404).send({ error: "Community not found" });
    if (target.ownerId !== userId) return reply.code(403).send({ error: "Only the owner can delete this community" });

    await db.delete(community).where(eq(community.id, id));

    getIO().to(`community:${id}`).emit("community:delete", { communityId: id });
    return reply.send({ message: "Community deleted" });
  });

  // Leave a community
  app.post<{
    Params: { id: string };
  }>("/api/communities/:id/leave", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const [membership] = await db
      .select({ role: communityMember.role })
      .from(communityMember)
      .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));

    if (!membership) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    let newOwnerId: string | null = null;

    if (membership.role === "owner") {
      // Find the next most senior member to promote (admins first, then earliest joined)
      const [next] = await db
        .select({ userId: communityMember.userId })
        .from(communityMember)
        .where(and(eq(communityMember.communityId, id), ne(communityMember.userId, userId)))
        .orderBy(
          sql`CASE WHEN ${communityMember.role} = 'admin' THEN 0 ELSE 1 END`,
          communityMember.joinedAt,
        )
        .limit(1);

      if (next) {
        newOwnerId = next.userId;
        await db.transaction(async (tx) => {
          await tx.delete(communityMember).where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));
          await tx.update(communityMember).set({ role: "owner" }).where(and(eq(communityMember.communityId, id), eq(communityMember.userId, newOwnerId!)));
          await tx.update(community).set({ ownerId: newOwnerId! }).where(eq(community.id, id));
        });
        broadcastInvalidation({ subtype: "community-role", communityId: id, userId: newOwnerId });
      } else {
        // Last member — community survives empty
        await db.delete(communityMember).where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));
      }
    } else {
      await db
        .delete(communityMember)
        .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));
    }

    broadcastInvalidation({ subtype: "community-role", communityId: id, userId });
    broadcastInvalidation({ subtype: "community-members", communityId: id });
    leaveRoom(userId, `community:${id}`);
    getIO().to(`community:${id}`).emit("membership:update", { communityId: id });

    return reply.send({ message: "Left community" });
  });

  // List community members with roles
  app.get<{
    Params: { id: string };
  }>("/api/communities/:id/members", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const [membership] = await db
      .select()
      .from(communityMember)
      .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, userId)));

    if (!membership) {
      return reply.code(403).send({ error: "You are not a member of this community" });
    }

    const rows = await db
      .select({
        userId: communityMember.userId,
        role: communityMember.role,
        name: user.name,
        username: user.username,
      })
      .from(communityMember)
      .innerJoin(user, eq(user.id, communityMember.userId))
      .where(eq(communityMember.communityId, id));

    const result = rows.map((r) => ({
      userId: r.userId,
      name: r.name,
      username: r.username ?? null,
      role: r.role,
    }));

    // Sort: owner first, then admins, then members
    const order: Record<string, number> = { owner: 0, admin: 1, member: 2 };
    result.sort((a, b) => (order[a.role] ?? 3) - (order[b.role] ?? 3));

    return reply.send(result);
  });

  // Update a member's role (owner only)
  app.patch<{
    Params: { id: string; userId: string };
    Body: { role: string };
  }>("/api/communities/:id/members/:userId", async (request, reply) => {
    const currentUserId = request.user!.id;
    const { id, userId: targetUserId } = request.params;
    const { role } = request.body;

    if (role !== "admin" && role !== "member") {
      return reply.code(400).send({ error: "Role must be 'admin' or 'member'" });
    }

    // Only owner can change roles
    const [currentMembership] = await db
      .select()
      .from(communityMember)
      .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, currentUserId)));

    if (!currentMembership || currentMembership.role !== "owner") {
      return reply.code(403).send({ error: "Only the owner can change member roles" });
    }

    // Can't change owner's role
    if (targetUserId === currentUserId) {
      return reply.code(400).send({ error: "Cannot change the owner's role" });
    }

    const [targetMembership] = await db
      .select()
      .from(communityMember)
      .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, targetUserId)));

    if (!targetMembership) {
      return reply.code(404).send({ error: "User is not a member of this community" });
    }

    await db
      .update(communityMember)
      .set({ role })
      .where(and(eq(communityMember.communityId, id), eq(communityMember.userId, targetUserId)));

    broadcastInvalidation({ subtype: "community-role", communityId: id, userId: targetUserId });
    return reply.send({ userId: targetUserId, role });
  });

}

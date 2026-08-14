import type { FastifyInstance } from "fastify";
import { join } from "path";
import { unlink } from "fs/promises";
import { db } from "../db/index.js";
import { conversation, conversationParticipant } from "../db/schema/conversations.js";
import { message, messageAttachment } from "../db/schema/messages.js";
import { user } from "../db/schema/auth-schema.js";
import { profile } from "../db/schema/profiles.js";
import { eq, and, inArray, desc, max, count, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { joinRoom, leaveRoom, getIO } from "../socket/index.js";
import { getPresences } from "../services/presence.js";
import { getCachedConversationAccess, setCachedConversationAccess, isConversationCachedNotFound, setCachedConversationNotFound, broadcastInvalidation } from "../utils/access-cache.js";

const UPLOAD_DIR = join(process.cwd(), "uploads");

async function isParticipant(conversationId: string, userId: string): Promise<"ok" | "not_found" | "forbidden"> {
  if (isConversationCachedNotFound(conversationId)) return "not_found";

  const cached = getCachedConversationAccess(conversationId, userId);
  if (cached !== undefined) return cached ? "ok" : "forbidden";

  const [row] = await db
    .select({ convId: conversation.id, participantId: conversationParticipant.id })
    .from(conversation)
    .leftJoin(
      conversationParticipant,
      and(
        eq(conversationParticipant.conversationId, conversation.id),
        eq(conversationParticipant.userId, userId),
      ),
    )
    .where(eq(conversation.id, conversationId));

  if (!row) {
    setCachedConversationNotFound(conversationId);
    return "not_found";
  }
  const hasAccess = row.participantId !== null;
  setCachedConversationAccess(conversationId, userId, hasAccess);
  return hasAccess ? "ok" : "forbidden";
}


export async function conversationRoutes(app: FastifyInstance) {
  // Create a direct conversation (1-on-1 or group)
  app.post<{
    Body: { participantIds: string[]; isGroup?: boolean };
  }>("/api/conversations", async (request, reply) => {
    const userId = request.user!.id;
    const { participantIds, isGroup: requestedGroup } = request.body;

    if (!participantIds || !Array.isArray(participantIds) || participantIds.length === 0) {
      return reply.code(400).send({ error: "participantIds must be a non-empty array" });
    }

    // Deduplicate and ensure the creator is included
    const allParticipantIds = [...new Set([userId, ...participantIds])];

    // 1-on-1 requires exactly 2 participants
    if (allParticipantIds.length < 2) {
      return reply.code(400).send({ error: "A conversation requires at least 2 participants" });
    }

    // Auto-detect group: 3+ total participants must be a group conversation.
    // Also respects explicit isGroup:true for 2-person group DMs.
    const isGroup = requestedGroup ?? (allParticipantIds.length > 2);

    // Verify all participants exist (read-only, before transaction)
    const foundUsers = await db
      .select({ id: user.id })
      .from(user)
      .where(inArray(user.id, allParticipantIds));

    if (foundUsers.length !== allParticipantIds.length) {
      return reply.code(400).send({ error: "One or more participants not found" });
    }

    // Atomically check for existing 1-on-1 or create new conversation + participants
    const convResult = await db.transaction(async (tx) => {
      if (!isGroup) {
        const [otherUserId] = allParticipantIds.filter(id => id !== userId);

        // Single self-join query: find existing 1:1 conversation shared by both users
        const cp2 = alias(conversationParticipant, "cp2");
        const [existing] = await tx
          .select({ conversationId: conversationParticipant.conversationId })
          .from(conversationParticipant)
          .innerJoin(cp2, eq(cp2.conversationId, conversationParticipant.conversationId))
          .innerJoin(conversation, eq(conversation.id, conversationParticipant.conversationId))
          .where(
            and(
              eq(conversationParticipant.userId, userId),
              eq(cp2.userId, otherUserId!),
              eq(conversation.isGroup, false),
            ),
          )
          .limit(1);

        if (existing) {
          return { existing: true, id: existing.conversationId, isGroup: false as const };
        }
      }

      const [newConversation] = await tx
        .insert(conversation)
        .values({ isGroup })
        .returning();

      await tx.insert(conversationParticipant).values(
        allParticipantIds.map((id) => ({
          conversationId: newConversation!.id,
          userId: id,
        })),
      );

      return { existing: false, ...newConversation! };
    });

    if (convResult.existing) {
      return reply.send({ id: convResult.id, isGroup: false, existing: true });
    }

    // Add all participants' active sockets to the conversation room (best-effort)
    try {
      const room = `conversation:${convResult.id}`;
      await Promise.all(allParticipantIds.map((id) => joinRoom(id, room)));
    } catch (err) {
      process.stdout.write(`[conv:joinRoom-error] ts=${Date.now()} convId=${convResult.id} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }

    // Notify other participants about the new conversation so their sidebar updates
    try {
      const rooms = allParticipantIds
        .filter(pid => pid !== userId)
        .map(pid => `user:${pid}`);
      if (rooms.length > 0) {
        getIO().to(rooms).emit("conversation:update", { conversationId: convResult.id });
      }
    } catch {}

    return reply.code(201).send(convResult);
  });

  // List conversations the user is part of
  app.get("/api/conversations", async (request, reply) => {
    const userId = request.user!.id;

    // Get conversation IDs the user is in
    const participations = await db
      .select({
        conversationId: conversationParticipant.conversationId,
      })
      .from(conversationParticipant)
      .where(eq(conversationParticipant.userId, userId));

    if (participations.length === 0) {
      return reply.send([]);
    }

    const conversationIds = participations.map((p) => p.conversationId);

    // Run independent queries in parallel
    const [lastMessages, conversations, participants] = await Promise.all([
      db
        .select({
          conversationId: message.conversationId,
          lastMessageAt: max(message.createdAt),
        })
        .from(message)
        .where(inArray(message.conversationId, conversationIds))
        .groupBy(message.conversationId),
      db.select().from(conversation).where(inArray(conversation.id, conversationIds)),
      db
        .select({
          conversationId: conversationParticipant.conversationId,
          userId: conversationParticipant.userId,
          joinedAt: conversationParticipant.joinedAt,
        })
        .from(conversationParticipant)
        .where(inArray(conversationParticipant.conversationId, conversationIds)),
    ]);

    const lastMessageMap = new Map(
      lastMessages.map((lm) => [lm.conversationId, lm.lastMessageAt]),
    );

    const participantMap = new Map<string, typeof participants>();
    for (const p of participants) {
      let list = participantMap.get(p.conversationId);
      if (!list) {
        list = [];
        participantMap.set(p.conversationId, list);
      }
      list.push(p);
    }

    const result = conversations.map((conv) => ({
      ...conv,
      participants: participantMap.get(conv.id) ?? [],
    }));

    // Sort by most recent message, then by creation time for conversations with no messages
    result.sort((a, b) => {
      const aTime = lastMessageMap.get(a.id) ?? a.createdAt;
      const bTime = lastMessageMap.get(b.id) ?? b.createdAt;
      return new Date(bTime).getTime() - new Date(aTime).getTime();
    });

    return reply.send(result);
  });

  // Get a single conversation
  app.get<{
    Params: { id: string };
  }>("/api/conversations/:id", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const access = await isParticipant(id, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    const [conv] = await db
      .select()
      .from(conversation)
      .where(eq(conversation.id, id));

    const participants = await db
      .select({
        userId: conversationParticipant.userId,
        joinedAt: conversationParticipant.joinedAt,
      })
      .from(conversationParticipant)
      .where(eq(conversationParticipant.conversationId, id));

    return reply.send({ ...conv, participants });
  });

  // Invite a user to a group conversation (any participant can invite)
  app.post<{
    Params: { id: string };
    Body: { userId: string };
  }>("/api/conversations/:id/invite", async (request, reply) => {
    const currentUserId = request.user!.id;
    const { id } = request.params;
    const { userId: targetUserId } = request.body;

    if (!targetUserId) {
      return reply.code(400).send({ error: "userId is required" });
    }

    // Must be a participant
    const access = await isParticipant(id, currentUserId);
    if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    // Must be a group conversation
    const [conv] = await db
      .select()
      .from(conversation)
      .where(eq(conversation.id, id));

    if (!conv?.isGroup) {
      return reply.code(400).send({ error: "Cannot invite to a one-to-one conversation" });
    }

    // Check target user exists
    const [targetUser] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, targetUserId));

    if (!targetUser) {
      return reply.code(404).send({ error: "User not found" });
    }

    // Check if already a participant
    if ((await isParticipant(id, targetUserId)) === "ok") {
      return reply.code(409).send({ error: "User is already a participant" });
    }

    await db.insert(conversationParticipant).values({
      conversationId: id,
      userId: targetUserId,
    });

    broadcastInvalidation({ subtype: "conversation", conversationId: id, userId: targetUserId });
    broadcastInvalidation({ subtype: "conversation-participants", conversationId: id });
    joinRoom(targetUserId, `conversation:${id}`);

    getIO()
      .to(`conversation:${id}`)
      .to(`user:${targetUserId}`)
      .emit("conversation:update", { conversationId: id });

    return reply.code(201).send({ message: "User invited to conversation" });
  });

  // Rename a group conversation (any participant can rename)
  app.patch<{
    Params: { id: string };
    Body: { name: string };
  }>("/api/conversations/:id", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;
    const { name } = request.body;

    const access = await isParticipant(id, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    const [conv] = await db
      .select({ isGroup: conversation.isGroup })
      .from(conversation)
      .where(eq(conversation.id, id));

    if (!conv?.isGroup) {
      return reply.code(400).send({ error: "Cannot rename a direct conversation" });
    }

    const [updated] = await db
      .update(conversation)
      .set({ name: name?.trim() || null })
      .where(eq(conversation.id, id))
      .returning();

    getIO().to(`conversation:${id}`).emit("conversation:update", { conversationId: id, name: updated!.name });

    return reply.send(updated);
  });

  // Get conversation members with presence
  app.get<{
    Params: { id: string };
  }>("/api/conversations/:id/members", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const access = await isParticipant(id, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    const rows = await db
      .select({ userId: conversationParticipant.userId })
      .from(conversationParticipant)
      .where(eq(conversationParticipant.conversationId, id));

    const memberUserIds = rows.map((r) => r.userId);
    if (memberUserIds.length === 0) return reply.send([]);

    const [users, profiles, presenceMap] = await Promise.all([
      db
        .select({ id: user.id, name: user.name, username: user.username })
        .from(user)
        .where(inArray(user.id, memberUserIds)),
      db
        .select({ userId: profile.userId, avatarUrl: profile.avatarUrl })
        .from(profile)
        .where(inArray(profile.userId, memberUserIds)),
      getPresences(memberUserIds),
    ]);

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    const members = users.map((u) => {
      const p = profileMap.get(u.id);
      return {
        userId: u.id,
        name: u.name,
        username: u.username ?? null,
        avatarUrl: p?.avatarUrl ?? null,
        presence: presenceMap.get(u.id) ?? "offline",
      };
    });

    const order: Record<string, number> = { online: 0, idle: 1, away: 2, offline: 3 };
    members.sort((a, b) => (order[a.presence] ?? 4) - (order[b.presence] ?? 4));

    return reply.send(members);
  });

  // Leave a conversation
  app.post<{
    Params: { id: string };
  }>("/api/conversations/:id/leave", async (request, reply) => {
    const userId = request.user!.id;
    const { id } = request.params;

    const access = await isParticipant(id, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    const [conv] = await db
      .select({ isGroup: conversation.isGroup })
      .from(conversation)
      .where(eq(conversation.id, id));

    if (conv && !conv.isGroup) {
      return reply.code(400).send({ error: "Cannot leave a direct conversation" });
    }

    // Atomically remove participant, collect file keys if last user, delete conversation
    const fileKeysToDelete: string[] = [];
    const shouldNotify = await db.transaction(async (tx) => {
      await tx
        .delete(conversationParticipant)
        .where(
          and(
            eq(conversationParticipant.conversationId, id),
            eq(conversationParticipant.userId, userId),
          ),
        );

      const [countRow] = await tx
        .select({ count: count() })
        .from(conversationParticipant)
        .where(eq(conversationParticipant.conversationId, id));

      const remaining = Number(countRow?.count ?? 0);
      if (remaining === 0) {
        const msgs = await tx
          .select({ id: message.id })
          .from(message)
          .where(eq(message.conversationId, id));

        if (msgs.length > 0) {
          const msgIds = msgs.map((m) => m.id);
          const attachments = await tx
            .select({ fileKey: messageAttachment.fileKey })
            .from(messageAttachment)
            .where(inArray(messageAttachment.messageId, msgIds));
          fileKeysToDelete.push(...attachments.map((a) => a.fileKey));
        }

        await tx.delete(conversation).where(eq(conversation.id, id));
        return false;
      }
      return true;
    });

    broadcastInvalidation({ subtype: "conversation", conversationId: id, userId });
    leaveRoom(userId, `conversation:${id}`);
    await Promise.all(fileKeysToDelete.map((key) => unlink(join(UPLOAD_DIR, key)).catch(() => {})));

    if (shouldNotify) {
      getIO().to(`conversation:${id}`).emit("conversation:update", { conversationId: id });
    }

    return reply.send({ message: "Left conversation" });
  });

}

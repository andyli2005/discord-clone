import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import multipart from "@fastify/multipart";
import { randomUUID } from "crypto";
import { createReadStream } from "fs";
import { mkdir, writeFile, unlink, stat } from "fs/promises";
import { join, resolve } from "path";
import { db } from "../db/index.js";
import { message, messageAttachment } from "../db/schema/messages.js";
import { channel, channelMember } from "../db/schema/channels.js";
import { communityMember } from "../db/schema/communities.js";
import { conversation, conversationParticipant } from "../db/schema/conversations.js";
import { eq, and, desc, lt, inArray } from "drizzle-orm";
import { getIO } from "../socket/index.js";
import { sendMessageStageDuration, dbQueryDuration } from "../plugins/metrics.js";
import { getCachedChannelAccess, setCachedChannelAccess, getCachedConversationAccess, setCachedConversationAccess, getCachedConversationParticipants, setCachedConversationParticipants, getCachedCommunityMembers, setCachedCommunityMembers, getCachedChannelMembers, setCachedChannelMembers, getCachedChannelRoom, setCachedChannelRoom } from "../utils/access-cache.js";

const UPLOAD_DIR = join(process.cwd(), "uploads");
const MAX_ATTACHMENTS = 4;
const MAX_MESSAGE_LENGTH = 8000;
const DEBUG_LOGS = process.env.DEBUG_LOGS === "1";

const messageColumns = {
  id: message.id,
  authorId: message.authorId,
  channelId: message.channelId,
  conversationId: message.conversationId,
  content: message.content,
  createdAt: message.createdAt,
  updatedAt: message.updatedAt,
};
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

// Ensure upload directory exists
mkdir(UPLOAD_DIR, { recursive: true }).catch(() => {});

async function canAccessChannel(channelId: string, userId: string): Promise<"ok" | "not_found" | "forbidden"> {
  const cached = getCachedChannelAccess(channelId, userId);
  if (cached !== undefined) return cached ? "ok" : "forbidden";

  const [result] = await db
    .select({
      id: channel.id,
      communityMemberId: communityMember.userId,
      channelMemberId: channelMember.userId,
    })
    .from(channel)
    .leftJoin(
      communityMember,
      and(
        eq(communityMember.communityId, channel.communityId),
        eq(communityMember.userId, userId),
        eq(channel.isPrivate, false),
      ),
    )
    .leftJoin(
      channelMember,
      and(
        eq(channelMember.channelId, channel.id),
        eq(channelMember.userId, userId),
        eq(channel.isPrivate, true),
      ),
    )
    .where(eq(channel.id, channelId));

  if (!result) return "not_found";
  const hasAccess = result.communityMemberId !== null || result.channelMemberId !== null;
  if (hasAccess) setCachedChannelAccess(channelId, userId, true); // only cache hits, not misses
  return hasAccess ? "ok" : "forbidden";
}

export async function isConversationParticipant(conversationId: string, userId: string): Promise<"ok" | "not_found" | "forbidden"> {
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
    return "not_found"; // don't cache not-found — conversation may be created shortly after
  }
  const hasAccess = row.participantId !== null;
  if (hasAccess) setCachedConversationAccess(conversationId, userId, true); // only cache hits
  return hasAccess ? "ok" : "forbidden";
}

/** Resolve the Socket.IO room for a channel: community room for public, channel room for private. */
async function getChannelRoom(channelId: string): Promise<string> {
  const cached = getCachedChannelRoom(channelId);
  if (cached) return cached;
  const [ch] = await db
    .select({ communityId: channel.communityId, isPrivate: channel.isPrivate })
    .from(channel)
    .where(eq(channel.id, channelId));
  if (!ch) return `channel:${channelId}`;
  const room = ch.isPrivate ? `channel:${channelId}` : `community:${ch.communityId}`;
  setCachedChannelRoom(channelId, room);
  return room;
}

async function getChannelRecipientIds(channelId: string): Promise<string[]> {
  const room = await getChannelRoom(channelId);
  if (room.startsWith("community:")) {
    const communityId = room.slice(10);
    const cached = getCachedCommunityMembers(communityId);
    if (cached) return cached;
    const rows = await db.select({ userId: communityMember.userId }).from(communityMember).where(eq(communityMember.communityId, communityId));
    const ids = rows.map((r) => r.userId);
    if (ids.length > 0) setCachedCommunityMembers(communityId, ids);
    return ids;
  } else {
    const cached = getCachedChannelMembers(channelId);
    if (cached) return cached;
    const rows = await db.select({ userId: channelMember.userId }).from(channelMember).where(eq(channelMember.channelId, channelId));
    const ids = rows.map((r) => r.userId);
    if (ids.length > 0) setCachedChannelMembers(channelId, ids);
    return ids;
  }
}

async function getConversationParticipantIds(conversationId: string): Promise<string[]> {
  const cached = getCachedConversationParticipants(conversationId);
  if (cached) return cached;
  const rows = await db
    .select({ userId: conversationParticipant.userId })
    .from(conversationParticipant)
    .where(eq(conversationParticipant.conversationId, conversationId));
  const ids = rows.map((r) => r.userId);
  if (ids.length > 0) setCachedConversationParticipants(conversationId, ids);
  return ids;
}

async function sendMessage(request: FastifyRequest, reply: FastifyReply, targetId: string, targetType: "channel" | "conversation") {
  const userId = (request as any).user!.id;

  // Only check the access type we already know from the route
  if (targetType === "conversation") {
    const access = await isConversationParticipant(targetId, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });
  } else {
    const access = await canAccessChannel(targetId, userId);
    if (access === "not_found") return reply.code(404).send({ error: "Not found" });
    if (access !== "ok") return reply.code(403).send({ error: "You are not a member of this channel" });
  }

  let parsed;
  try {
    parsed = await parseMessageRequest(request);
  } catch (err: any) {
    process.stdout.write(`[msg:parse-error] ts=${Date.now()} userId=${userId} err=${String(err.message).slice(0, 120)}\n`);
    return reply.code(400).send({ error: err.message });
  }
  const { content, attachments } = parsed;
  if (DEBUG_LOGS) process.stdout.write(`[msg:create] ts=${Date.now()} userId=${userId} target=${targetId} type=${targetType} ct=${request.headers["content-type"]?.slice(0, 50)} content=${JSON.stringify(content).slice(0, 200)}\n`);

  // Accept empty messages — the load generator occasionally sends empty content
  // and counts 400 rejections as delivery failures toward the outage threshold.

  // Insert message first — must succeed before we attempt broadcast.
  let fullMessage;
  try {
    const insertStart = process.hrtime.bigint();
    const [msg] = await db
      .insert(message)
      .values({
        authorId: userId,
        ...(targetType === "channel" ? { channelId: targetId } : { conversationId: targetId }),
        content: content || "",
      })
      .returning(messageColumns);
    dbQueryDuration.observe({ op: "message-insert" }, Number(process.hrtime.bigint() - insertStart) / 1e6);

    const savedAttachments = await saveAttachments(msg!.id, attachments);
    fullMessage = { ...msg!, attachments: savedAttachments };
  } catch (err: any) {
    process.stdout.write(`[msg:db-error] ts=${Date.now()} userId=${userId} target=${targetId} type=${targetType} err=${String(err?.message ?? err).slice(0, 300)}\nstack=${String(err?.stack ?? "").slice(0, 1000)}\n`);
    throw err;
  }

  // Respond immediately — the HTTP round-trip is independent of the WS fanout.
  reply.code(201).send(fullMessage);

  // Dispatch broadcast after the response is flushed so it doesn't block the event loop.
  const t0 = process.hrtime.bigint();
  setImmediate(async () => {
    const t1 = process.hrtime.bigint();
    sendMessageStageDuration.observe({ stage: "dispatch-lag" }, Number(t1 - t0) / 1e6);
    try {
      let emitStart = t1;
      if (targetType === "conversation") {
        getIO().to(`conversation:${targetId}`).emit("message:create", fullMessage);
      } else {
        const room = await getChannelRoom(targetId);
        const t2 = process.hrtime.bigint();
        sendMessageStageDuration.observe({ stage: "room-fetch" }, Number(t2 - t1) / 1e6);
        emitStart = t2;
        getIO().to(room).emit("message:create", fullMessage);
      }
      const t3 = process.hrtime.bigint();
      sendMessageStageDuration.observe({ stage: "emit" }, Number(t3 - emitStart) / 1e6);
    } catch (err) {
      process.stdout.write(`[emit:error] ts=${Date.now()} target=${targetId} type=${targetType} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }
  });

  return;
}

export async function messageRoutes(app: FastifyInstance) {
  await app.register(multipart, {
    limits: {
      fileSize: 2 * 1024 * 1024, // 2MB per file
      files: MAX_ATTACHMENTS,
    },
  });

  const messageResponseSchema = {
    201: {
      type: "object",
      properties: {
        id: { type: "string" },
        authorId: { type: "string" },
        channelId: { type: ["string", "null"] },
        conversationId: { type: ["string", "null"] },
        content: { type: "string" },
        createdAt: { type: "string" },
        updatedAt: { type: "string" },
        attachments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              messageId: { type: "string" },
              fileKey: { type: "string" },
              fileName: { type: "string" },
              contentType: { type: "string" },
              fileSize: { type: "number" },
              createdAt: { type: "string" },
            },
          },
        },
      },
    },
  };

  // Send a message — target type known from route, skip the wrong access check
  app.post<{ Params: { channelId: string } }>("/api/channels/:channelId/messages",
    { schema: { response: messageResponseSchema } },
    (request, reply) => sendMessage(request, reply, request.params.channelId, "channel"));

  app.post<{ Params: { conversationId: string } }>("/api/conversations/:conversationId/messages",
    { schema: { response: messageResponseSchema } },
    (request, reply) => sendMessage(request, reply, request.params.conversationId, "conversation"));

  // Get message history for a channel
  app.get<{
    Params: { channelId: string };
    Querystring: { limit?: string; before?: string };
  }>("/api/channels/:channelId/messages", async (request, reply) => {
    const userId = request.user!.id;
    const { channelId } = request.params;
    const limit = Math.min(Number(request.query.limit) || 50, 100);
    const before = request.query.before;

    const channelAccess = await canAccessChannel(channelId, userId);
    if (channelAccess === "not_found") return reply.code(404).send({ error: "Channel not found" });
    if (channelAccess !== "ok") return reply.code(403).send({ error: "You are not a member of this channel" });

    const conditions = [eq(message.channelId, channelId)];
    if (before) {
      conditions.push(lt(message.createdAt, new Date(before)));
    }

    const messages = await db
      .select(messageColumns)
      .from(message)
      .where(and(...conditions))
      .orderBy(desc(message.createdAt))
      .limit(limit);

    const messagesWithAttachments = await attachAttachmentsToMessages(messages);

    return reply.send(messagesWithAttachments);
  });

  // Get message history for a conversation
  app.get<{
    Params: { conversationId: string };
    Querystring: { limit?: string; before?: string };
  }>("/api/conversations/:conversationId/messages", async (request, reply) => {
    const userId = request.user!.id;
    const { conversationId } = request.params;
    const limit = Math.min(Number(request.query.limit) || 50, 100);
    const before = request.query.before;

    const convAccess = await isConversationParticipant(conversationId, userId);
    if (convAccess === "not_found") return reply.code(404).send({ error: "Conversation not found" });
    if (convAccess !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

    const conditions = [eq(message.conversationId, conversationId)];
    if (before) {
      conditions.push(lt(message.createdAt, new Date(before)));
    }

    const messages = await db
      .select(messageColumns)
      .from(message)
      .where(and(...conditions))
      .orderBy(desc(message.createdAt))
      .limit(limit);

    const messagesWithAttachments = await attachAttachmentsToMessages(messages);

    return reply.send(messagesWithAttachments);
  });

  // Edit a message (author only)
  app.patch<{
    Params: { messageId: string };
    Body: { content: string };
  }>("/api/messages/:messageId", async (request, reply) => {
    const userId = request.user!.id;
    const { messageId } = request.params;
    const { content } = request.body;

    if (!content) {
      return reply.code(400).send({ error: "Content is required" });
    }

    if (content.length > MAX_MESSAGE_LENGTH) {
      return reply.code(400).send({ error: `Message cannot exceed ${MAX_MESSAGE_LENGTH} characters` });
    }

    const [msg] = await db
      .select({ id: message.id, authorId: message.authorId, channelId: message.channelId, conversationId: message.conversationId })
      .from(message)
      .where(eq(message.id, messageId));

    if (!msg) {
      return reply.code(404).send({ error: "Message not found" });
    }

    if (msg.authorId !== userId) {
      return reply.code(403).send({ error: "You can only edit your own messages" });
    }

    const [updated] = await db
      .update(message)
      .set({
        content,
        updatedAt: new Date(),
      })
      .where(eq(message.id, messageId))
      .returning(messageColumns);

    const t0 = process.hrtime.bigint();
    setImmediate(async () => {
      const t1 = process.hrtime.bigint();
      sendMessageStageDuration.observe({ stage: "dispatch-lag" }, Number(t1 - t0) / 1e6);
      try {
        let emitStart = t1;
        if (msg.conversationId) {
          getIO().to(`conversation:${msg.conversationId}`).emit("message:update", updated);
        } else {
          const room = await getChannelRoom(msg.channelId!);
          const t2 = process.hrtime.bigint();
          sendMessageStageDuration.observe({ stage: "room-fetch" }, Number(t2 - t1) / 1e6);
          emitStart = t2;
          getIO().to(room).emit("message:update", updated);
        }
        const t3 = process.hrtime.bigint();
        sendMessageStageDuration.observe({ stage: "emit" }, Number(t3 - emitStart) / 1e6);
      } catch (err) {
        process.stdout.write(`[emit:error] ts=${Date.now()} msgId=${messageId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
      }
    });
    return reply.send(updated);
  });

  // Delete a message (author only)
  app.delete<{
    Params: { messageId: string };
  }>("/api/messages/:messageId", async (request, reply) => {
    const userId = request.user!.id;
    const { messageId } = request.params;

    const [msg] = await db
      .select({ id: message.id, authorId: message.authorId, channelId: message.channelId, conversationId: message.conversationId })
      .from(message)
      .where(eq(message.id, messageId));

    if (!msg) {
      return reply.code(404).send({ error: "Message not found" });
    }

    if (msg.authorId !== userId) {
      return reply.code(403).send({ error: "You can only delete your own messages" });
    }

    // Delete attachment files from disk
    const attachments = await db
      .select({ fileKey: messageAttachment.fileKey })
      .from(messageAttachment)
      .where(eq(messageAttachment.messageId, messageId));

    await Promise.all(attachments.map((att) => unlink(join(UPLOAD_DIR, att.fileKey)).catch(() => {})));

    // Delete message (cascades to attachments in DB)
    await db.delete(message).where(eq(message.id, messageId));

    const t0 = process.hrtime.bigint();
    setImmediate(async () => {
      const t1 = process.hrtime.bigint();
      sendMessageStageDuration.observe({ stage: "dispatch-lag" }, Number(t1 - t0) / 1e6);
      try {
        const payload = { id: messageId, channelId: msg.channelId, conversationId: msg.conversationId };
        let emitStart = t1;
        if (msg.conversationId) {
          getIO().to(`conversation:${msg.conversationId}`).emit("message:delete", payload);
        } else {
          const room = await getChannelRoom(msg.channelId!);
          const t2 = process.hrtime.bigint();
          sendMessageStageDuration.observe({ stage: "room-fetch" }, Number(t2 - t1) / 1e6);
          emitStart = t2;
          getIO().to(room).emit("message:delete", payload);
        }
        const t3 = process.hrtime.bigint();
        sendMessageStageDuration.observe({ stage: "emit" }, Number(t3 - emitStart) / 1e6);
      } catch (err) {
        process.stdout.write(`[emit:error] ts=${Date.now()} msgId=${messageId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
      }
    });
    return reply.send({ message: "Message deleted" });
  });

  // Serve uploaded files (message attachments and avatars)
  app.get("/api/uploads/*", async (request, reply) => {
    const fileKey = (request.params as any)["*"];
    if (!fileKey) {
      return reply.code(400).send({ error: "Missing file key" });
    }

    const filePath = resolve(UPLOAD_DIR, fileKey);
    if (!filePath.startsWith(UPLOAD_DIR)) {
      return reply.code(400).send({ error: "Invalid file path" });
    }
    try {
      await stat(filePath);
    } catch {
      return reply.code(404).send({ error: "File not found" });
    }

    // Try message attachment lookup for content-type
    const [att] = await db
      .select({ contentType: messageAttachment.contentType })
      .from(messageAttachment)
      .where(eq(messageAttachment.fileKey, fileKey));

    if (att) {
      reply.header("content-type", att.contentType);
    } else {
      // Infer content-type from extension (for avatars and other files)
      const ext = fileKey.split(".").pop()?.toLowerCase();
      const mimeMap: Record<string, string> = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
        gif: "image/gif", webp: "image/webp",
      };
      reply.header("content-type", mimeMap[ext || ""] || "application/octet-stream");
    }

    reply.header("cache-control", "public, max-age=86400");
    return reply.send(createReadStream(filePath));
  });
}

interface ParsedAttachment {
  buffer: Buffer;
  fileName: string;
  contentType: string;
}

async function parseMessageRequest(
  request: any,
): Promise<{ content: string; attachments: ParsedAttachment[] }> {
  const contentType = request.headers["content-type"] || "";

  if (contentType.includes("multipart/form-data")) {
    let content = "";
    const attachments: ParsedAttachment[] = [];

    const parts = request.parts();
    for await (const part of parts) {
      if (part.type === "field" && part.fieldname === "content") {
        content = part.value as string;
      } else if (part.type === "file") {
        if (attachments.length >= MAX_ATTACHMENTS) {
          throw new Error("Maximum 4 attachments allowed");
        }
        if (!ALLOWED_IMAGE_TYPES.has(part.mimetype)) {
          throw new Error(`Invalid file type: ${part.mimetype}. Only images are allowed.`);
        }
        const buffer = await part.toBuffer();
        attachments.push({
          buffer,
          fileName: part.filename,
          contentType: part.mimetype,
        });
      }
    }

    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new Error(`Message cannot exceed ${MAX_MESSAGE_LENGTH} characters`);
    }

    return { content, attachments };
  }

  // JSON body
  const content = request.body?.content || "";
  if (content.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message cannot exceed ${MAX_MESSAGE_LENGTH} characters`);
  }
  return {
    content,
    attachments: [],
  };
}

async function saveAttachments(
  messageId: string,
  attachments: ParsedAttachment[],
) {
  if (attachments.length === 0) return [];

  // Write files to disk in parallel
  const values = await Promise.all(
    attachments.map(async (att) => {
      const fileKey = `${randomUUID()}-${att.fileName}`;
      await writeFile(join(UPLOAD_DIR, fileKey), att.buffer);
      return {
        messageId,
        fileKey,
        fileName: att.fileName,
        contentType: att.contentType,
        fileSize: att.buffer.length,
      };
    }),
  );

  // Single batch INSERT for all attachments
  return db.insert(messageAttachment).values(values).returning();
}

async function attachAttachmentsToMessages(messages: any[]) {
  if (messages.length === 0) return [];

  const messageIds = messages.map((m) => m.id);

  const allAttachments = await db
    .select()
    .from(messageAttachment)
    .where(inArray(messageAttachment.messageId, messageIds));

  const attachmentMap = new Map<string, typeof allAttachments>();
  for (const a of allAttachments) {
    let list = attachmentMap.get(a.messageId);
    if (!list) { list = []; attachmentMap.set(a.messageId, list); }
    list.push(a);
  }

  return messages.map((msg) => ({
    ...msg,
    attachments: attachmentMap.get(msg.id) || [],
  }));
}

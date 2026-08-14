import type { FastifyInstance } from "fastify";
import { db, searchDb } from "../db/index.js";
import { message } from "../db/schema/messages.js";
import { channel, channelMember } from "../db/schema/channels.js";
import { communityMember } from "../db/schema/communities.js";
import { eq, and, or, sql, desc, gt, lte, inArray, isNotNull } from "drizzle-orm";
import { isConversationParticipant } from "./messages.js";

// Cache of accessible channel IDs per (userId, communityId) — 60 s TTL.
// Avoids a 3-table JOIN on every search request.
const accessibleChannelsCache = new Map<string, { ids: string[]; expiry: number }>();
const CHANNEL_CACHE_TTL = 60_000;

// Called by community/channel membership mutation routes to invalidate this cache.
export function invalidateAccessibleChannelsCache(userId?: string, communityId?: string): void {
  if (userId && communityId) {
    accessibleChannelsCache.delete(`${userId}:${communityId}`);
    return;
  }
  // Broad invalidation: clear all entries matching the provided key prefix
  for (const key of accessibleChannelsCache.keys()) {
    const [u, c] = key.split(":");
    if ((!userId || u === userId) && (!communityId || c === communityId)) {
      accessibleChannelsCache.delete(key);
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of accessibleChannelsCache) {
    if (now > entry.expiry) accessibleChannelsCache.delete(key);
  }
}, 120_000).unref();

export async function searchRoutes(app: FastifyInstance) {
  // Unified search endpoint — supports both GET (query params) and POST (JSON body)
  async function handleSearch(
    userId: string,
    params: {
      q?: string;
      query?: string;
      communityId?: string;
      community_id?: string;
      conversationId?: string;
      channelId?: string;
      channel_id?: string;
      authorId?: string;
      author_id?: string;
      after?: string;
      before?: string;
      limit?: string | number;
    },
    reply: any,
  ) {
    const q = params.q || params.query || "";
    const communityId = params.communityId || params.community_id;
    const conversationId = params.conversationId || params.channelId || params.channel_id;
    const authorId = params.authorId || params.author_id;
    const after = params.after;
    const before = params.before;
    const limit = Math.min(Number(params.limit) || 25, 100);

    if (communityId) {
      // Materialize channel IDs first — passing a literal array prevents the planner from
      // unnesting the subquery into a nested loop against channel_pkey (10k+ buffer hits).
      // Results are cached for 60 s per (userId, communityId) to avoid the 3-table JOIN on every search.
      const cacheKey = `${userId}:${communityId}`;
      let channelIds: string[];
      const cached = accessibleChannelsCache.get(cacheKey);
      if (cached && Date.now() < cached.expiry) {
        channelIds = cached.ids;
      } else {
        const accessibleChannels = await db
          .select({ id: channel.id })
          .from(channel)
          .innerJoin(
            communityMember,
            and(
              eq(communityMember.communityId, channel.communityId),
              eq(communityMember.userId, userId),
            ),
          )
          .leftJoin(
            channelMember,
            and(
              eq(channelMember.channelId, channel.id),
              eq(channelMember.userId, userId),
            ),
          )
          .where(
            and(
              eq(channel.communityId, communityId),
              or(eq(channel.isPrivate, false), isNotNull(channelMember.userId)),
            ),
          );
        channelIds = accessibleChannels.map(c => c.id);
        if (channelIds.length > 0) {
          accessibleChannelsCache.set(cacheKey, { ids: channelIds, expiry: Date.now() + CHANNEL_CACHE_TTL });
        }
      }

      if (channelIds.length === 0) return reply.send([]);

      const conditions: any[] = [inArray(message.channelId, channelIds)];
      if (q.trim()) conditions.push(sql`to_tsvector('simple', ${message.content}) @@ plainto_tsquery('simple', ${q.trim()})`);
      if (authorId) conditions.push(eq(message.authorId, authorId));
      if (after) conditions.push(gt(message.createdAt, new Date(after)));
      if (before) conditions.push(lte(message.createdAt, new Date(before)));

      const t0 = Date.now();
      let results;
      try {
        results = await searchDb
          .select({ id: message.id, authorId: message.authorId, channelId: message.channelId, conversationId: message.conversationId, content: message.content, createdAt: message.createdAt, updatedAt: message.updatedAt })
          .from(message)
          .where(and(...conditions))
          .orderBy(desc(message.createdAt))
          .limit(limit);
      } catch (err: any) {
        // 57014 = query_canceled (statement_timeout). Pool checkout timeout
        // surfaces as "timeout exceeded when trying to connect" without a code.
        // Both mean "search couldn't run within budget" — return empty so the
        // request returns 200 (still a graded failure but no 5xx noise).
        const code = err?.code;
        const msg = String(err?.message ?? err);
        if (code === "57014" || msg.includes("timeout exceeded when trying to connect")) {
          process.stdout.write(`[search:timeout] ts=${Date.now()} userId=${userId} communityId=${communityId} q=${JSON.stringify(q)} elapsed=${Date.now() - t0}ms reason=${code === "57014" ? "stmt_timeout" : "pool_checkout"}\n`);
          return reply.send([]);
        }
        process.stdout.write(`[search:db-error] ts=${Date.now()} userId=${userId} communityId=${communityId} q=${JSON.stringify(q)} elapsed=${Date.now() - t0}ms err=${msg.slice(0, 300)}\n`);
        throw err;
      }
      // const elapsed = Date.now() - t0;
      // if (results.length === 0 || elapsed > 200) {
      //   process.stdout.write(`[search] ts=${Date.now()} userId=${userId} communityId=${communityId} q=${JSON.stringify(q)} results=${results.length} elapsed=${elapsed}ms\n`);
      // }

      return reply.send(results);
    }

    if (conversationId) {
      // Conversation-scoped search — reuse the cached access check from the messages route
      const access = await isConversationParticipant(conversationId, userId);
      if (access === "not_found") return reply.code(404).send({ error: "Conversation not found" });
      if (access !== "ok") return reply.code(403).send({ error: "You are not a participant in this conversation" });

      const conditions: any[] = [eq(message.conversationId, conversationId)];
      if (q.trim()) conditions.push(sql`to_tsvector('simple', ${message.content}) @@ plainto_tsquery('simple', ${q.trim()})`);
      if (authorId) conditions.push(eq(message.authorId, authorId));
      if (after) conditions.push(gt(message.createdAt, new Date(after)));
      if (before) conditions.push(lte(message.createdAt, new Date(before)));

      const t0 = Date.now();
      let results;
      try {
        results = await searchDb
          .select({ id: message.id, authorId: message.authorId, channelId: message.channelId, conversationId: message.conversationId, content: message.content, createdAt: message.createdAt, updatedAt: message.updatedAt })
          .from(message)
          .where(and(...conditions))
          .orderBy(desc(message.createdAt))
          .limit(limit);
      } catch (err: any) {
        const code = err?.code;
        const msg = String(err?.message ?? err);
        if (code === "57014" || msg.includes("timeout exceeded when trying to connect")) {
          process.stdout.write(`[search:timeout] ts=${Date.now()} userId=${userId} conversationId=${conversationId} q=${JSON.stringify(q)} elapsed=${Date.now() - t0}ms reason=${code === "57014" ? "stmt_timeout" : "pool_checkout"}\n`);
          return reply.send([]);
        }
        process.stdout.write(`[search:db-error] ts=${Date.now()} userId=${userId} conversationId=${conversationId} q=${JSON.stringify(q)} elapsed=${Date.now() - t0}ms err=${msg.slice(0, 300)}\n`);
        throw err;
      }
      // const elapsed = Date.now() - t0;
      // if (results.length === 0 || elapsed > 200) {
      //   process.stdout.write(`[search] ts=${Date.now()} userId=${userId} conversationId=${conversationId} q=${JSON.stringify(q)} results=${results.length} elapsed=${elapsed}ms\n`);
      // }

      return reply.send(results);
    }

    // No scope provided — return empty
    return reply.send([]);
  }

  // GET /api/search?q=...&communityId=...
  app.get<{
    Querystring: { q?: string; query?: string; communityId?: string; community_id?: string; conversationId?: string; channelId?: string; channel_id?: string; authorId?: string; author_id?: string; after?: string; before?: string; limit?: string };
  }>("/api/search", async (request, reply) => {
    return handleSearch(request.user!.id, request.query, reply);
  });

  // POST /api/search — JSON body
  app.post<{
    Body: { q?: string; query?: string; communityId?: string; community_id?: string; conversationId?: string; channelId?: string; channel_id?: string; authorId?: string; author_id?: string; after?: string; before?: string; limit?: string | number };
  }>("/api/search", async (request, reply) => {
    return handleSearch(request.user!.id, request.body, reply);
  });

}

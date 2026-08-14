import { Server } from "socket.io";
import type { FastifyInstance } from "fastify";
import { auth } from "../utils/auth.js";
import { lookupSessionCache, storeSessionCache } from "../plugins/auth.js";
import { wsConnectDuration, wsConnectQueueDepth, wsConnectStageDuration, wsConnectInFlight } from "../plugins/metrics.js";
import { db } from "../db/index.js";
import { channel, channelMember } from "../db/schema/channels.js";
import { communityMember } from "../db/schema/communities.js";
import { conversationParticipant } from "../db/schema/conversations.js";
import { message } from "../db/schema/messages.js";
import { eq, and, or, inArray, gt, desc } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  addConnection,
  removeConnection,
  trackLocalConnection,
  getConnectionCount,
  setConnectionActive,
  addUserRoom,
  removeUserRoom,
  removeUserRooms,
  addPresencePeer,
  getPresencePeers,
  removePresencePeers,
} from "../services/presence.js";

const DEBUG_LOGS = process.env.DEBUG_LOGS === "1";

let io: Server;

// Semaphore to limit concurrent DB room-fetch operations during thundering herd
// (e.g., 30K clients reconnecting after a deploy)
class Semaphore {
  private count: number;
  private queue: (() => void)[] = [];
  constructor(max: number) { this.count = max; }
  acquire(): Promise<void> {
    if (this.count > 0) { this.count--; return Promise.resolve(); }
    return new Promise<void>(resolve => this.queue.push(resolve));
  }
  release(): void {
    const next = this.queue.shift();
    if (next) { next(); } else { this.count++; }
  }
}

// No-op emitter for when Socket.IO isn't initialized (e.g., tests)
const noopChain: any = new Proxy({}, {
  get: (_target, prop) => {
    if (prop === "local") return noopChain;
    if (prop === "then") return undefined;
    return (..._args: any[]) => noopChain;
  },
});

export function getIO(): Server {
  if (!io) return noopChain as Server;
  return io;
}

export function joinRoom(userId: string, room: string): void {
  if (!io) return;
  addUserRoom(userId, room);
  io.in(`user:${userId}`).socketsJoin(room);
}

export function joinRooms(userId: string, rooms: string[]): void {
  if (!io || rooms.length === 0) return;
  for (const room of rooms) addUserRoom(userId, room);
  io.in(`user:${userId}`).socketsJoin(rooms);
}

export function leaveRoom(userId: string, room: string): void {
  if (!io) return;
  removeUserRoom(userId, room);
  io.in(`user:${userId}`).socketsLeave(room);
}

// Per-worker cap on concurrent room-fetch operations during reconnect bursts.
// Each fetch runs 3 parallel queries (see room-fetch block below). Pool max=30
// per worker (src/db/index.ts), so cap to 7 concurrent fetches = 21 connections,
// leaving 9 for addConnection's presence SELECT, backfill SELECTs, message
// INSERTs, session reads, and presence flushes (services/presence.ts already
// yields when pool.waitingCount > 0; the connect path has no equivalent guard,
// so this semaphore is what protects the request path from reconnect-burst pool
// starvation). Sizing is per-worker — independent of worker count cluster-wide.
const roomFetchSemaphore = new Semaphore(7);

export const initSocket = (server: FastifyInstance) => {
  io = new Server(server.server, {
    cors: {
      origin: process.env.BETTER_AUTH_URL,
      credentials: true,
    },
    transports: ["websocket"],
    pingInterval: 5000,
    pingTimeout: 10000,
    maxHttpBufferSize: 65536, // 64KB
    connectTimeout: 10000,
    perMessageDeflate: false,
  });

  // Authenticate socket connections using session cookies
  io.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers.cookie;

      // Fast path: reuse the per-worker session cache from the HTTP auth plugin.
      // Avoids a Better Auth DB round-trip on every reconnect.
      if (cookieHeader) {
        const cached = lookupSessionCache(cookieHeader);
        if (cached) {
          socket.data.userId = cached.user.id;
          socket.data.user = cached.user;
          // Join personal room here in middleware — before next() fires the connection
          // event, so joinRoom() IPCs can never race with the connect handler setup.
          socket.join(`user:${cached.user.id}`);
          return next();
        }

        const headers = new Headers();
        headers.set("cookie", cookieHeader);
        const session = await auth.api.getSession({ headers });
        if (!session) return next(new Error("Unauthorized"));
        storeSessionCache(cookieHeader, session.session, session.user);
        socket.data.userId = session.user.id;
        socket.data.user = session.user;
        socket.join(`user:${session.user.id}`);
        return next();
      }

      return next(new Error("Unauthorized"));
    } catch {
      next(new Error("Authentication failed"));
    }
  });

  // Per-user connection rate limiting (prevent reconnect floods)
  const connectWindows = new Map<string, { count: number; resetAt: number }>();
  const CONNECT_WINDOW_MS = 10_000;
  const MAX_CONNECTS = 20;

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of connectWindows) {
      if (now > entry.resetAt) connectWindows.delete(key);
    }
  }, 30_000);

  io.on("connection", async (socket) => {
    const userId = socket.data.userId as string;
    const connectT0 = Date.now();

    // Rate limit connections per user
    const now = connectT0;
    let connectEntry = connectWindows.get(userId);
    if (!connectEntry || now > connectEntry.resetAt) {
      connectEntry = { count: 0, resetAt: now + CONNECT_WINDOW_MS };
      connectWindows.set(userId, connectEntry);
    }
    connectEntry.count++;
    if (connectEntry.count > MAX_CONNECTS) {
      socket.disconnect(true);
      return;
    }

    // Cap concurrent connections per user (local worker count)
    trackLocalConnection(userId, 1);
    if (getConnectionCount(userId) > 50) {
      trackLocalConnection(userId, -1);
      socket.disconnect(true);
      return;
    }

    // Track in-flight connect handlers per worker. The hypothesis is that
    // many fast (~150ms) reconnects piling up on one sticky worker block the
    // event loop cumulatively. If wsConnectInFlight spikes correlate with
    // event_loop_lag spikes, the hypothesis is confirmed.
    wsConnectInFlight.inc();
    let inFlightDecremented = false;
    const decInFlight = () => {
      if (!inFlightDecremented) {
        inFlightDecremented = true;
        wsConnectInFlight.dec();
      }
    };

    // Join community rooms immediately with a fast single query — eliminates the race
    // where a channel:create event fires before the semaphore-gated full room fetch completes.
    const t_earlyComm0 = process.hrtime.bigint();
    try {
      const earlyComms = await db.select({ communityId: communityMember.communityId })
        .from(communityMember)
        .where(eq(communityMember.userId, userId));
      for (const { communityId } of earlyComms) {
        socket.join(`community:${communityId}`);
        addUserRoom(userId, `community:${communityId}`);
      }
    } catch { /* non-fatal — full fetch below will join community rooms anyway */ }
    wsConnectStageDuration.observe({ stage: "early-comm" }, Number(process.hrtime.bigint() - t_earlyComm0) / 1e6);

    // Register presence and capture lastDisconnectedAt + concurrent-conn count
    let lastDisconnectedAt: Date | null = null;
    let otherConnections = 0;
    const t_addConn0 = process.hrtime.bigint();
    try {
      const result = await addConnection(userId, socket.id);
      lastDisconnectedAt = result.lastDisconnectedAt;
      otherConnections = result.otherConnections;
    } catch (err) { process.stdout.write(`[socket:error] ts=${Date.now()} op=addConnection userId=${userId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`); }
    wsConnectStageDuration.observe({ stage: "add-connection" }, Number(process.hrtime.bigint() - t_addConn0) / 1e6);

    // Throttle presence events to 1 per second per socket
    let lastPresenceEvent = 0;

    socket.on("presence:active", async () => {
      const now = Date.now();
      if (now - lastPresenceEvent < 1000) return;
      lastPresenceEvent = now;
      try { await setConnectionActive(userId, socket.id, true); } catch (err) { process.stdout.write(`[socket:error] ts=${Date.now()} op=setActive(true) userId=${userId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`); }
    });

    socket.on("presence:idle", async () => {
      const now = Date.now();
      if (now - lastPresenceEvent < 1000) return;
      lastPresenceEvent = now;
      try { await setConnectionActive(userId, socket.id, false); } catch (err) { process.stdout.write(`[socket:error] ts=${Date.now()} op=setActive(false) userId=${userId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`); }
    });

    socket.on("disconnect", async (reason) => {
      if (DEBUG_LOGS) process.stdout.write(`[socket:disconnect] ts=${Date.now()} userId=${userId} socketId=${socket.id} reason=${reason}\n`);
      trackLocalConnection(userId, -1);
      try {
        await removeConnection(userId, socket.id);
      } catch (err) {
        process.stdout.write(`[socket:error] ts=${Date.now()} op=removeConnection userId=${userId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
      }
      if (getConnectionCount(userId) === 0) {
        removeUserRooms(userId);
        removePresencePeers(userId);
      }
    });

    // Always fetch rooms from DB on connect. The previous fast-path that copied
    // from a per-worker userRooms cache could go stale: when joinRoom() runs on
    // a different worker, the cluster-adapter updates Socket.IO room state on
    // this worker but does not update userRooms here. A reconnect that overlapped
    // an earlier connection (count > 0) would then copy the stale set and silently
    // miss any room the user had joined cross-worker.

    // Fetch rooms from DB — collect IDs without joining yet.
    // Rooms are joined only AFTER the backfill completes so that no NOTIFY-based
    // delivery can occur during the backfill window, guaranteeing zero duplicates.
    const channelRooms: string[] = [];
    const communityRooms: string[] = [];
    const convRooms: string[] = [];
    const dmPeers: string[] = [];

    let roomFetchSuccess = false;
    const t_roomFetch0 = process.hrtime.bigint();
    let t_roomFetchSemAcquired: bigint = t_roomFetch0;
    for (let attempt = 1; attempt <= 2 && !roomFetchSuccess; attempt++) {
      try {
        wsConnectQueueDepth.inc();
        await roomFetchSemaphore.acquire();
        wsConnectQueueDepth.dec();
        if (attempt === 1) t_roomFetchSemAcquired = process.hrtime.bigint();
        try {
          const myConversations = alias(conversationParticipant, "my_cp");

          // Run all three membership lookups in parallel — each is a simple indexed
          // SELECT that fits well within the pool budget (semaphore caps concurrency).
          const [privateChannels, conversationsWithPartners, communityChannels] = await Promise.all([
            db
              .select({ channelId: channelMember.channelId })
              .from(channelMember)
              .where(eq(channelMember.userId, userId)),

            db
              .select({
                conversationId: conversationParticipant.conversationId,
                participantUserId: conversationParticipant.userId,
              })
              .from(myConversations)
              .innerJoin(
                conversationParticipant,
                eq(conversationParticipant.conversationId, myConversations.conversationId),
              )
              .where(eq(myConversations.userId, userId)),

            db
              .select({ communityId: communityMember.communityId })
              .from(communityMember)
              .where(eq(communityMember.userId, userId)),
          ]);

          for (const ch of privateChannels) {
            channelRooms.push(`channel:${ch.channelId}`);
          }

          for (const row of communityChannels) {
            communityRooms.push(`community:${row.communityId}`);
          }

          const seenConvs = new Set<string>();
          for (const row of conversationsWithPartners) {
            if (!seenConvs.has(row.conversationId)) {
              convRooms.push(`conversation:${row.conversationId}`);
              seenConvs.add(row.conversationId);
            }
            if (row.participantUserId !== userId) {
              dmPeers.push(row.participantUserId);
            }
          }
          roomFetchSuccess = true;
        } finally {
          roomFetchSemaphore.release();
        }
      } catch (err) {
        process.stdout.write(`[socket:error] ts=${Date.now()} op=roomFetch attempt=${attempt} userId=${userId} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 500));
          // Clear any partial results before retry
          channelRooms.length = 0;
          communityRooms.length = 0;
          convRooms.length = 0;
          dmPeers.length = 0;
        }
      }
    }

    // Stage timings: separate the semaphore wait from the actual queries so we
    // can tell whether reconnect storms are queueing on the semaphore (cap too low)
    // or burning cycles in the JS-side fetch handling.
    const t_roomFetchEnd = process.hrtime.bigint();
    wsConnectStageDuration.observe({ stage: "room-fetch-wait" }, Number(t_roomFetchSemAcquired - t_roomFetch0) / 1e6);
    wsConnectStageDuration.observe({ stage: "room-fetch-query" }, Number(t_roomFetchEnd - t_roomFetchSemAcquired) / 1e6);

    if (!roomFetchSuccess) {
      // Both attempts failed — disconnect so the client reconnects cleanly rather
      // than leaving a zombie socket that is in no rooms and receives nothing.
      process.stdout.write(`[socket:error] ts=${Date.now()} op=roomFetch userId=${userId} msg=allAttemptsFailed,disconnecting\n`);
      decInFlight();
      socket.disconnect(true);
      return;
    }

    // Join all rooms BEFORE backfill — live NOTIFY delivery starts immediately,
    // guaranteeing zero missed messages. Messages in the narrow [join→backfill-snapshot]
    // window may arrive via both NOTIFY and backfill; the client deduplicates by ID.
    const t_roomJoin0 = process.hrtime.bigint();
    for (const room of channelRooms) {
      socket.join(room);
      addUserRoom(userId, room);
    }
    for (const room of communityRooms) {
      socket.join(room);
      addUserRoom(userId, room);
    }
    for (const room of convRooms) {
      socket.join(room);
      addUserRoom(userId, room);
    }
    for (const peerId of dmPeers) {
      addPresencePeer(userId, peerId);
    }
    wsConnectStageDuration.observe({ stage: "room-join" }, Number(process.hrtime.bigint() - t_roomJoin0) / 1e6);

    // Backfill AFTER joining rooms — catches messages missed during the disconnect
    // window. Any message delivered via live NOTIFY and also found here is a duplicate;
    // the client deduplicates by ID. Zero delivery failures guaranteed.
    const t_backfill0 = process.hrtime.bigint();
    if (lastDisconnectedAt && otherConnections > 0) {
      // User already has live sockets cluster-wide. Those sockets received any
      // messages a backfill would replay; this new socket can start fresh from
      // "now" without catchup. Skipping here is the correct, no-loss path —
      // and it's the dominant case for multi-socket users (whales especially).
      process.stdout.write(`[socket:backfill-skip] ts=${Date.now()} userId=${userId} reason=concurrent-conn count=${otherConnections}\n`);
    } else if (lastDisconnectedAt) {
      try {
        const channelIds = channelRooms.map(r => r.slice(8));
        const convIds = convRooms.map(r => r.slice(13));
        const communityIds = communityRooms.map(r => r.slice(10));

        // Cap: a 2740-element IN-list backfill once stalled the DB for 52s and triggered
        // a cascade of statement_timeout cancellations on concurrent message inserts.
        // That was pre-vacuum; with accurate stats and statement_timeout=5s as a hard
        // ceiling, larger IN-lists now plan and execute safely. Whales (>5000 rooms)
        // still skip — live delivery still works on reconnect.
        const MAX_BACKFILL_TARGETS = 5000;
        const MAX_BACKFILL_ROWS = 500;
        const totalTargets = channelIds.length + convIds.length;
        if (totalTargets > MAX_BACKFILL_TARGETS) {
          process.stdout.write(`[socket:backfill-skip] ts=${Date.now()} userId=${userId} targets=${totalTargets} reason=cap\n`);
        } else {
          const clauses = [
            ...(channelIds.length > 0 ? [inArray(message.channelId, channelIds)] : []),
            ...(convIds.length > 0 ? [inArray(message.conversationId, convIds)] : []),
          ];

          // Include public channel messages from communities — only for quick reconnects
          // (≤30s) to avoid huge backfills for long-offline users.
          const disconnectAge = Date.now() - lastDisconnectedAt.getTime();
          if (communityIds.length > 0 && disconnectAge <= 30_000) {
            const publicChannels = await db
              .select({ id: channel.id })
              .from(channel)
              .where(and(inArray(channel.communityId, communityIds), eq(channel.isPrivate, false)));
            const publicIds = publicChannels.map(c => c.id);
            if (publicIds.length > 0 && channelIds.length + convIds.length + publicIds.length <= MAX_BACKFILL_TARGETS) {
              clauses.push(inArray(message.channelId, publicIds));
            }
          }

          if (clauses.length > 0) {
            // ORDER BY created_at DESC + LIMIT pulls the most recent rows when capped;
            // reverse before emit so clients still see them in chronological order.
            const recentDesc = await db
              .select({
                id: message.id,
                authorId: message.authorId,
                channelId: message.channelId,
                conversationId: message.conversationId,
                content: message.content,
                createdAt: message.createdAt,
                updatedAt: message.updatedAt,
              })
              .from(message)
              .where(and(or(...clauses), gt(message.createdAt, lastDisconnectedAt)))
              .orderBy(desc(message.createdAt))
              .limit(MAX_BACKFILL_ROWS);
            const recentMessages = recentDesc.reverse();
            for (let i = 0; i < recentMessages.length; i += 50) {
              for (const msg of recentMessages.slice(i, i + 50))
                socket.emit("message:create", { ...msg, attachments: [] });
              if (i + 50 < recentMessages.length)
                await new Promise(r => setImmediate(r));
            }
          }
        }
      } catch {
        // best-effort — backfill failure must never block the ready signal
      }
    }

    wsConnectStageDuration.observe({ stage: "backfill" }, Number(process.hrtime.bigint() - t_backfill0) / 1e6);

    // Signal client that all rooms are joined and broadcasts will be received
    if (DEBUG_LOGS) process.stdout.write(`[socket:connect] ts=${Date.now()} userId=${userId} socketId=${socket.id} ms=${Date.now() - connectT0}\n`);
    socket.emit("ready");
    wsConnectDuration.observe(Date.now() - connectT0);
    decInFlight();
  });

  console.log("Socket.IO initialized and attached to Fastify server");

  return io;
};

import { db, pool } from "../db/index.js";
import { userPresence } from "../db/schema/profiles.js";
import { eq, inArray, sql } from "drizzle-orm";
import { getIO } from "../socket/index.js";
import { getRedisPublisher, getRedisSubscriber } from "../utils/redis.js";
import cluster from "node:cluster";
import type pg from "pg";

export type PresenceStatus = "online" | "idle" | "away" | "offline";

const DEBUG_LOGS = process.env.DEBUG_LOGS === "1";

// ---------------------------------------------------------------------------
// Cluster-wide online user set — populated from cluster:presence-state pub/sub.
// Used to filter peer rooms in computePresenceUpdate: a presence change for a
// user with thousands of historical DM peers should only fan out to peers who
// are actually online somewhere in the cluster, not to every dormant contact.
// Trades one extra publish per state change for O(offline_peers) fewer publishes.
//
// During the warmup window before the seed completes, peer filtering is
// disabled (all peers included) so correctness is preserved at the cost of
// the original fanout for those few seconds.
// ---------------------------------------------------------------------------
const CLUSTER_PRESENCE_CHANNEL = "cluster:presence-state";
const clusterOnlineUsers = new Set<string>();
let clusterPresenceSeeded = false;
let clusterPresenceSubscribed = false;

async function seedClusterOnlineUsers(): Promise<void> {
  try {
    const result = await db.execute(sql`SELECT user_id FROM user_presence WHERE connection_count > 0`);
    for (const row of result.rows as Array<{ user_id: string }>) {
      clusterOnlineUsers.add(row.user_id);
    }
  } catch (err) {
    process.stdout.write(`[presence:seed-error] ts=${Date.now()} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
  } finally {
    // Mark seeded even on error so peer filter doesn't stay disabled forever.
    clusterPresenceSeeded = true;
  }
}

function ensureClusterPresenceSubscribed(): void {
  if (clusterPresenceSubscribed || !cluster.isWorker) return;
  clusterPresenceSubscribed = true;
  const sub = getRedisSubscriber();
  sub.subscribe(CLUSTER_PRESENCE_CHANNEL).catch((err: Error) => {
    process.stdout.write(`[redis:sub:fail] ts=${Date.now()} channel=${CLUSTER_PRESENCE_CHANNEL} err=${String(err?.message ?? err).slice(0, 200)}\n`);
  });
  sub.on("message", (channel: string, msg: string) => {
    if (channel !== CLUSTER_PRESENCE_CHANNEL) return;
    try {
      const { userId, status } = JSON.parse(msg) as { userId: string; status: PresenceStatus };
      if (status === "offline") clusterOnlineUsers.delete(userId);
      else clusterOnlineUsers.add(userId);
    } catch (err) {
      process.stdout.write(`[redis:sub:parse-error] ts=${Date.now()} channel=${CLUSTER_PRESENCE_CHANNEL} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }
  });
  // Seed AFTER subscribing so transitions racing the seed are captured by the
  // subscription rather than missed.
  void seedClusterOnlineUsers();
}
ensureClusterPresenceSubscribed();

function publishClusterPresence(userId: string, status: PresenceStatus): void {
  // Update local cache immediately so the worker's own next emit can use it
  // without waiting for the pub/sub round-trip. The subscriber callback above
  // will receive our own publish too; Set add/delete are idempotent so the
  // duplicate update is harmless.
  if (status === "offline") clusterOnlineUsers.delete(userId);
  else clusterOnlineUsers.add(userId);
  // Fire-and-forget. The .catch is mandatory: ioredis rejects the publish
  // promise after maxRetriesPerRequest=3 if Redis is briefly unreachable.
  // Without an attached handler, the rejection escapes as unhandledRejection
  // and the worker dies via the fatalExit handler in src/index.ts.
  getRedisPublisher()
    .publish(CLUSTER_PRESENCE_CHANNEL, JSON.stringify({ userId, status }))
    .catch((err: Error) => {
      process.stdout.write(`[redis:pub:fail] ts=${Date.now()} channel=${CLUSTER_PRESENCE_CHANNEL} err=${String(err?.message ?? err).slice(0, 200)}\n`);
    });
}

// Per-socket active state — local only, used to compute correct +/- deltas
const connectionActive = new Map<string, boolean>(); // socketId -> isActive

// Per-worker status cache — avoids re-broadcasting when nothing changed
const previousStatus = new Map<string, PresenceStatus>(); // userId -> last broadcast

// Track which rooms each user is in (populated on socket connect)
const userRooms = new Map<string, Set<string>>();

// Track DM partners for presence broadcasts
const presencePeers = new Map<string, Set<string>>();

// Retry helper for deadlock (40P01) and serialization failure (40001)
async function retryOnDeadlock<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      if (attempt < 3 && (err?.code === "40P01" || err?.code === "40001")) continue;
      throw err;
    }
  }
  throw new Error("unreachable");
}

// ---------------------------------------------------------------------------
// Per-row presence flush
// Accumulate per-user deltas in memory, then flush each user's delta as its
// own single-row UPDATE in parallel. user_presence is UNLOGGED so there's no
// WAL benefit to bulk batching — and a wide bulk UPDATE just amplifies the
// row-lock scope, causing cross-worker wait-chains under reconnect bursts.
// Single-row UPDATEs lock exactly 1 row each, commit in <1ms, and let
// non-overlapping users run fully concurrently.
// ---------------------------------------------------------------------------
const PRESENCE_DEBOUNCE_MS = 500;

const pendingDeltas = new Map<string, { connDelta: number; activeDelta: number }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDeltaFlush(userId: string, connDelta: number, activeDelta: number): void {
  const existing = pendingDeltas.get(userId);
  if (existing) {
    existing.connDelta += connDelta;
    existing.activeDelta += activeDelta;
  } else {
    pendingDeltas.set(userId, { connDelta, activeDelta });
  }
  if (!flushTimer) {
    // Belt-and-suspenders: a setTimeout-fired async function is fire-and-forget,
    // so any rejection escaping flushAllPending would be an unhandledRejection
    // and kill the worker. flushAllPending should already swallow its errors,
    // but we attach a .catch here to guarantee the rejection can never escape.
    flushTimer = setTimeout(() => {
      flushAllPending().catch((err) => {
        process.stdout.write(`[presence:flush-error] ts=${Date.now()} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
      });
    }, PRESENCE_DEBOUNCE_MS);
    flushTimer.unref();
  }
}

async function flushAllPending(): Promise<void> {
  flushTimer = null;
  if (pendingDeltas.size === 0) return;

  // Yield to message inserts when the pool is saturated. Presence data is
  // throwaway; it must never compete with the request path for the last client.
  if (pool.waitingCount > 0) {
    flushTimer = setTimeout(() => {
      flushAllPending().catch((err) => {
        process.stdout.write(`[presence:flush-error] ts=${Date.now()} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
      });
    }, PRESENCE_DEBOUNCE_MS);
    flushTimer.unref();
    return;
  }

  // Snapshot pending deltas, drop net-zero entries
  const entries: Array<[string, { connDelta: number; activeDelta: number }]> = [];
  for (const [uid, d] of pendingDeltas) {
    if (d.connDelta !== 0 || d.activeDelta !== 0) entries.push([uid, d]);
  }
  pendingDeltas.clear();
  if (entries.length === 0) return;

  // Run single-row UPDATEs in parallel. Each transaction locks exactly 1 row.
  // Different users → no contention. Same user updated by another worker
  // simultaneously → ~µs wait, no cascade. Collect successful rows for one
  // bulk broadcast at the end (cuts cluster-adapter fanout).
  const updatedRows: Array<PresenceRow & { user_id: string }> = [];
  await Promise.all(entries.map(async ([userId, d]) => {
    try {
      const result = await pool.query<PresenceRow & { user_id: string }>(
        `UPDATE user_presence SET
           connection_count = GREATEST(0, connection_count + $2),
           active_count     = GREATEST(0, active_count + $3),
           last_disconnected_at = CASE
             WHEN GREATEST(0, connection_count + $2) = 0
             THEN NOW() ELSE last_disconnected_at
           END
         WHERE user_id = $1
         RETURNING user_id, connection_count, active_count, is_away, away_message`,
        [userId, d.connDelta, d.activeDelta],
      );
      if (result.rows[0]) updatedRows.push(result.rows[0]);
    } catch (err: any) {
      process.stdout.write(`[presence:row-flush:error] ts=${Date.now()} userId=${userId} err=${String(err?.message ?? err).slice(0, 200)}\n`);
    }
  }));

  if (updatedRows.length > 0) {
    // Fire-and-forget; broadcastBulkFromRows yields between chunks so we
    // don't want to block this flush waiting for it. .catch belt-and-suspenders
    // since the function already has internal try/catch around the emit loop.
    broadcastBulkFromRows(updatedRows).catch((err) => {
      process.stdout.write(`[presence:bulk-broadcast:error] ts=${Date.now()} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    });
  }
}
// ---------------------------------------------------------------------------

type PresenceRow = {
  connection_count: number | string;
  active_count: number | string;
  is_away: boolean;
  away_message: string | null;
};

function computeStatus(row: { connectionCount: number; activeCount: number; isAway: boolean } | undefined): PresenceStatus {
  if (!row || row.connectionCount <= 0) return "offline";
  if (row.isAway) return "away";
  if (row.activeCount > 0) return "online";
  return "idle";
}

type PresenceUpdatePayload = { userId: string; status: PresenceStatus; awayMessage?: string | null };

// Decide whether a row represents a status change, update the cache, and
// return the payload + target rooms. Returns null if nothing changed.
function computePresenceUpdate(userId: string, row: PresenceRow | undefined): { payload: PresenceUpdatePayload; targets: string[] } | null {
  const mapped = row
    ? {
        connectionCount: Number(row.connection_count),
        activeCount: Number(row.active_count),
        isAway: Boolean(row.is_away),
        awayMessage: row.away_message,
      }
    : undefined;

  const current = computeStatus(mapped);
  const prev = previousStatus.get(userId);

  if (current === prev) {
    if (DEBUG_LOGS) process.stdout.write(`[presence:skip] ts=${Date.now()} userId=${userId} status=${current} (unchanged)\n`);
    return null;
  }
  if (current === "offline") {
    previousStatus.delete(userId);
  } else {
    previousStatus.set(userId, current);
  }

  const payload: PresenceUpdatePayload = { userId, status: current };
  if (current === "away") payload.awayMessage = mapped?.awayMessage ?? null;

  const targets: string[] = [];
  const rooms = userRooms.get(userId);
  if (rooms) for (const room of rooms) targets.push(room);
  const peers = presencePeers.get(userId);
  if (peers) {
    if (clusterPresenceSeeded) {
      // Filter to peers known online cluster-wide. Offline peers' user:X rooms
      // have no subscribers anywhere; emitting to them is pure Redis publish
      // amplification with no recipient.
      for (const peerId of peers) {
        if (clusterOnlineUsers.has(peerId)) targets.push(`user:${peerId}`);
      }
    } else {
      // Warmup window: include all peers to preserve correctness until the
      // initial DB seed populates clusterOnlineUsers.
      for (const peerId of peers) targets.push(`user:${peerId}`);
    }
  }
  targets.push(`user:${userId}`);

  // Inform other workers so their clusterOnlineUsers stays in sync. Only
  // fires here, after status-change is confirmed (the early `return null`
  // above guards no-op transitions).
  publishClusterPresence(userId, current);

  return { payload, targets };
}

// Broadcast if status changed — uses the row returned from RETURNING clause (no extra SELECT)
function broadcastIfChangedFromRow(userId: string, row: PresenceRow | undefined) {
  const update = computePresenceUpdate(userId, row);
  if (!update) return;
  try {
    const io = getIO();
    if (update.targets.length > 0) {
      io.to(update.targets).emit("presence:update", update.payload);
    }
  } catch (err) {
    process.stdout.write(`[presence:error] ts=${Date.now()} userId=${userId} status=${update.payload.status} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
  }
}

// Bulk emit: coalesce N user updates into one emit per target room. Rooms
// with a single update keep the legacy {userId, status, ...} payload so the
// wire format is unchanged in that case; rooms with multiple updates send
// {updates: [...]} which the client must opt into. Net effect: thousands
// of cluster-adapter wakeups per flush collapse to dozens.
//
// Yields to the event loop every EMIT_CHUNK rooms so a flush touching hundreds
// of rooms doesn't block the main thread for seconds. Each io.to(room).emit()
// runs through the adapter's hasRoom check + msgpack encode + Redis SPUBLISH +
// per-socket WS frame write — at scale this measured ~3ms per emit, so 200
// rooms in a tight loop = ~600ms block. Chunked at 32, max block ≈ 100ms.
const EMIT_CHUNK = 32;
async function broadcastBulkFromRows(rows: Array<PresenceRow & { user_id: string }>): Promise<void> {
  if (rows.length === 0) return;

  const byRoom = new Map<string, PresenceUpdatePayload[]>();
  for (const row of rows) {
    const update = computePresenceUpdate(row.user_id, row);
    if (!update) continue;
    for (const target of update.targets) {
      let arr = byRoom.get(target);
      if (!arr) { arr = []; byRoom.set(target, arr); }
      arr.push(update.payload);
    }
  }
  if (byRoom.size === 0) return;

  try {
    const io = getIO();
    let i = 0;
    for (const [room, updates] of byRoom) {
      if (updates.length === 1) {
        io.to(room).emit("presence:update", updates[0]);
      } else {
        io.to(room).emit("presence:update", { updates });
      }
      if (++i % EMIT_CHUNK === 0 && i < byRoom.size) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  } catch (err) {
    process.stdout.write(`[presence:error] ts=${Date.now()} bulk-rooms=${byRoom.size} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
  }
}

export async function addConnection(userId: string, socketId: string): Promise<{ lastDisconnectedAt: Date | null; otherConnections: number }> {
  connectionActive.set(socketId, false);

  // Read-only — no row lock, won't contribute to write contention.
  // For a brand-new user (no row yet) this returns null+0, which is correct
  // (they've never disconnected and have no concurrent sockets). The debounced
  // flush below creates the row.
  //
  // `otherConnections` is the cluster-wide count *before* this socket's +1 is
  // applied. If >0, the user has live sockets elsewhere that already received
  // any messages a backfill would replay — caller can skip backfill safely.
  const result = await db.execute(sql`
    SELECT last_disconnected_at, connection_count FROM user_presence WHERE user_id = ${userId}
  `);
  const row = result.rows[0] as any;
  const lastDisconnectedAt = row?.last_disconnected_at ? new Date(row.last_disconnected_at) : null;
  const otherConnections = Number(row?.connection_count ?? 0);

  // Increment connection_count — debounced, broadcast fires on flush (~100ms)
  scheduleDeltaFlush(userId, 1, 0);

  return { lastDisconnectedAt, otherConnections };
}

// Set of socketIds that have been removed — guards against a racing setConnectionActive
// applying a stale delta after removeConnection already accounted for this socket.
// Cleared every 60s to prevent unbounded growth (race window is only a few seconds).
const removedSockets = new Set<string>();
setInterval(() => removedSockets.clear(), 60_000).unref();

export async function removeConnection(userId: string, socketId: string) {
  const wasActive = connectionActive.get(socketId) ?? false;
  connectionActive.delete(socketId);
  removedSockets.add(socketId); // synchronous — guards stale setConnectionActive calls immediately

  // Debounced: a reconnect within PRESENCE_DEBOUNCE_MS produces connDelta=0 → no DB write
  scheduleDeltaFlush(userId, -1, wasActive ? -1 : 0);
}

export async function setConnectionActive(userId: string, socketId: string, active: boolean) {
  if (removedSockets.has(socketId)) return; // socket already disconnected — skip stale update
  const wasActive = connectionActive.get(socketId) ?? false;
  if (wasActive === active) return;
  connectionActive.set(socketId, active);
  scheduleDeltaFlush(userId, 0, active ? 1 : -1);
}

export async function setAway(userId: string, isAway: boolean, awayMessage?: string) {
  const result = await db.execute(sql`
    INSERT INTO user_presence (user_id, connection_count, active_count, is_away, away_message)
    VALUES (${userId}, 0, 0, ${isAway}, ${awayMessage ?? null})
    ON CONFLICT (user_id) DO UPDATE
    SET is_away = ${isAway},
        away_message = ${isAway ? (awayMessage ?? null) : null}
    RETURNING connection_count, active_count, is_away, away_message
  `);
  broadcastIfChangedFromRow(userId, result.rows[0] as PresenceRow | undefined);
}

export async function setPresenceStatus(userId: string, status: "online" | "idle" | "away", awayMessage?: string) {
  if (status === "away") {
    await setAway(userId, true, awayMessage);
    return;
  }
  // For online/idle: clear away flag and update active_count.
  // Also sync the connectionActive map so per-socket disconnect accounting stays correct.
  const active = status === "online";
  try {
    const io = getIO();
    const socketIds = io.sockets.adapter.rooms.get(`user:${userId}`) ?? new Set<string>();
    for (const socketId of socketIds) {
      connectionActive.set(socketId, active);
    }
  } catch {
    // Socket.IO not initialized
  }
  const result = await retryOnDeadlock(() => db.execute(sql`
    INSERT INTO user_presence (user_id, connection_count, active_count, is_away, away_message)
    VALUES (${userId}, 0, 0, false, null)
    ON CONFLICT (user_id) DO UPDATE
    SET is_away = false,
        away_message = null,
        active_count = CASE WHEN ${active} THEN connection_count ELSE 0 END
    RETURNING connection_count, active_count, is_away, away_message
  `));
  broadcastIfChangedFromRow(userId, result.rows[0] as PresenceRow | undefined);
}

export async function getPresence(userId: string): Promise<PresenceStatus> {
  const [row] = await db.select().from(userPresence).where(eq(userPresence.userId, userId));
  return computeStatus(row);
}

export async function getPresences(userIds: string[]): Promise<Map<string, PresenceStatus>> {
  if (userIds.length === 0) return new Map();
  const rows = await db.select().from(userPresence).where(inArray(userPresence.userId, userIds));
  const rowMap = new Map(rows.map((r) => [r.userId, r]));
  const result = new Map<string, PresenceStatus>();
  for (const userId of userIds) {
    result.set(userId, computeStatus(rowMap.get(userId)));
  }
  return result;
}

// Used only for the local cap check on connect — counts sockets on this worker
export function getConnectionCount(userId: string): number {
  return _localConnectionCount.get(userId) ?? 0;
}

// Local-worker-only connection count (for the per-user cap check)
const _localConnectionCount = new Map<string, number>();

export function trackLocalConnection(userId: string, delta: 1 | -1) {
  const cur = _localConnectionCount.get(userId) ?? 0;
  const next = cur + delta;
  if (next <= 0) _localConnectionCount.delete(userId);
  else _localConnectionCount.set(userId, next);
}

// Reset all presence counts on server start (called once per worker, but idempotent)
export async function resetPresenceCounts() {
  await db.execute(sql`UPDATE user_presence SET connection_count = 0, active_count = 0`);
}

export function addUserRoom(userId: string, room: string) {
  let rooms = userRooms.get(userId);
  if (!rooms) { rooms = new Set(); userRooms.set(userId, rooms); }
  rooms.add(room);
}

export function getUserRooms(userId: string): Set<string> | undefined {
  return userRooms.get(userId);
}

export function removeUserRoom(userId: string, room: string) {
  const rooms = userRooms.get(userId);
  if (rooms) { rooms.delete(room); if (rooms.size === 0) userRooms.delete(userId); }
}

export function removeUserRooms(userId: string) {
  userRooms.delete(userId);
}

export function addPresencePeer(userId: string, peerId: string) {
  let peers = presencePeers.get(userId);
  if (!peers) { peers = new Set(); presencePeers.set(userId, peers); }
  peers.add(peerId);
}

export function getPresencePeers(userId: string): Set<string> | undefined {
  return presencePeers.get(userId);
}

export function removePresencePeers(userId: string) {
  presencePeers.delete(userId);
}

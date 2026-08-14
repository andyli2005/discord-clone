// In-memory caches for hot-path access checks.
// Per-worker, short TTL. Sticky sessions ensure the same user
// hits the same worker, so cache hit rate is high.

const CHANNEL_ACCESS_TTL = 15 * 60 * 1000; // 15 minutes
const ROLE_TTL = 30 * 60 * 1000; // 30 minutes

// Max entries per cache — evict oldest 10% when exceeded to prevent unbounded growth
// under sustained load (30K users × many channels = potentially millions of entries)
const MAX_CACHE_ENTRIES = 50_000;

function evictOldest<K, V>(map: Map<K, V>): void {
  const toDelete = Math.floor(MAX_CACHE_ENTRIES * 0.1);
  let deleted = 0;
  for (const key of map.keys()) {
    if (deleted++ >= toDelete) break;
    map.delete(key);
  }
}

interface CacheEntry<T> {
  value: T;
  expiry: number;
}

const channelAccessCache = new Map<string, CacheEntry<boolean>>();
const communityRoleCache = new Map<string, CacheEntry<string | null>>();
const conversationAccessCache = new Map<string, CacheEntry<boolean>>();
const conversationNotFoundCache = new Map<string, number>(); // conversationId -> expiry
const conversationParticipantsCache = new Map<string, CacheEntry<string[]>>();
const communityMembersCache = new Map<string, CacheEntry<string[]>>();
const channelMembersCache = new Map<string, CacheEntry<string[]>>();
const channelRoomCache = new Map<string, string>();

// Clean up expired entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of channelAccessCache) {
    if (now > entry.expiry) channelAccessCache.delete(key);
  }
  for (const [key, entry] of communityRoleCache) {
    if (now > entry.expiry) communityRoleCache.delete(key);
  }
  for (const [key, entry] of conversationAccessCache) {
    if (now > entry.expiry) conversationAccessCache.delete(key);
  }
  for (const [key, expiry] of conversationNotFoundCache) {
    if (now > expiry) conversationNotFoundCache.delete(key);
  }
  for (const [key, entry] of conversationParticipantsCache) {
    if (now > entry.expiry) conversationParticipantsCache.delete(key);
  }
  for (const [key, entry] of communityMembersCache) {
    if (now > entry.expiry) communityMembersCache.delete(key);
  }
  for (const [key, entry] of channelMembersCache) {
    if (now > entry.expiry) channelMembersCache.delete(key);
  }
}, 60_000);

export function getCachedChannelAccess(channelId: string, userId: string): boolean | undefined {
  const entry = channelAccessCache.get(`${channelId}:${userId}`);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedChannelAccess(channelId: string, userId: string, result: boolean): void {
  if (channelAccessCache.size >= MAX_CACHE_ENTRIES) evictOldest(channelAccessCache);
  channelAccessCache.set(`${channelId}:${userId}`, { value: result, expiry: Date.now() + CHANNEL_ACCESS_TTL });
}

export function getCachedCommunityRole(communityId: string, userId: string): string | null | undefined {
  const entry = communityRoleCache.get(`${communityId}:${userId}`);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedCommunityRole(communityId: string, userId: string, role: string | null): void {
  if (communityRoleCache.size >= MAX_CACHE_ENTRIES) evictOldest(communityRoleCache);
  communityRoleCache.set(`${communityId}:${userId}`, { value: role, expiry: Date.now() + ROLE_TTL });
}

export function getCachedConversationAccess(conversationId: string, userId: string): boolean | undefined {
  const entry = conversationAccessCache.get(`${conversationId}:${userId}`);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedConversationAccess(conversationId: string, userId: string, result: boolean): void {
  if (conversationAccessCache.size >= MAX_CACHE_ENTRIES) evictOldest(conversationAccessCache);
  conversationAccessCache.set(`${conversationId}:${userId}`, { value: result, expiry: Date.now() + CHANNEL_ACCESS_TTL });
}

export function invalidateConversationAccess(conversationId: string, userId: string): void {
  conversationAccessCache.delete(`${conversationId}:${userId}`);
}

export function isConversationCachedNotFound(conversationId: string): boolean {
  const expiry = conversationNotFoundCache.get(conversationId);
  return expiry !== undefined && Date.now() < expiry;
}

export function setCachedConversationNotFound(conversationId: string): void {
  conversationNotFoundCache.set(conversationId, Date.now() + CHANNEL_ACCESS_TTL);
}

export function getCachedConversationParticipants(conversationId: string): string[] | undefined {
  const entry = conversationParticipantsCache.get(conversationId);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedConversationParticipants(conversationId: string, userIds: string[]): void {
  if (conversationParticipantsCache.size >= MAX_CACHE_ENTRIES) evictOldest(conversationParticipantsCache);
  conversationParticipantsCache.set(conversationId, { value: userIds, expiry: Date.now() + CHANNEL_ACCESS_TTL });
}

export function invalidateConversationParticipants(conversationId: string): void {
  conversationParticipantsCache.delete(conversationId);
}

export function getCachedCommunityMembers(communityId: string): string[] | undefined {
  const entry = communityMembersCache.get(communityId);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedCommunityMembers(communityId: string, userIds: string[]): void {
  if (communityMembersCache.size >= MAX_CACHE_ENTRIES) evictOldest(communityMembersCache);
  communityMembersCache.set(communityId, { value: userIds, expiry: Date.now() + CHANNEL_ACCESS_TTL });
}

export function invalidateCommunityMembers(communityId: string): void {
  communityMembersCache.delete(communityId);
}

export function getCachedChannelMembers(channelId: string): string[] | undefined {
  const entry = channelMembersCache.get(channelId);
  if (entry && Date.now() < entry.expiry) return entry.value;
  return undefined;
}

export function setCachedChannelMembers(channelId: string, userIds: string[]): void {
  if (channelMembersCache.size >= MAX_CACHE_ENTRIES) evictOldest(channelMembersCache);
  channelMembersCache.set(channelId, { value: userIds, expiry: Date.now() + CHANNEL_ACCESS_TTL });
}

export function invalidateChannelMembers(channelId: string): void {
  channelMembersCache.delete(channelId);
}

export function getCachedChannelRoom(channelId: string): string | undefined {
  return channelRoomCache.get(channelId);
}

export function setCachedChannelRoom(channelId: string, room: string): void {
  channelRoomCache.set(channelId, room);
}

export function invalidateChannelRoomCache(channelId: string): void {
  channelRoomCache.delete(channelId);
}

export function invalidateChannelAccess(channelId: string, userId: string): void {
  channelAccessCache.delete(`${channelId}:${userId}`);
}

export function invalidateCommunityRole(communityId: string, userId: string): void {
  communityRoleCache.delete(`${communityId}:${userId}`);
}

// Cross-worker cache invalidation via Redis pub/sub.
// Each worker subscribes on startup; broadcastInvalidation publishes a JSON
// payload that all workers (including the sender) receive and apply locally.
// Self-receive is fine because applyInvalidation is idempotent.
import cluster from "node:cluster";
import { getRedisPublisher, getRedisSubscriber } from "./redis.js";

const CACHE_INVALIDATE_CHANNEL = "cache:invalidate";

export type CacheInvalidationMsg =
  | { subtype: "conversation"; conversationId: string; userId: string }
  | { subtype: "channel"; channelId: string; userId: string }
  | { subtype: "community-role"; communityId: string; userId: string }
  | { subtype: "conversation-participants"; conversationId: string }
  | { subtype: "community-members"; communityId: string }
  | { subtype: "channel-members"; channelId: string }
  | { subtype: "channel-room"; channelId: string };

export function applyInvalidation(msg: CacheInvalidationMsg): void {
  if (msg.subtype === "conversation") {
    invalidateConversationAccess(msg.conversationId, msg.userId);
  } else if (msg.subtype === "channel") {
    invalidateChannelAccess(msg.channelId, msg.userId);
  } else if (msg.subtype === "community-role") {
    invalidateCommunityRole(msg.communityId, msg.userId);
  } else if (msg.subtype === "conversation-participants") {
    invalidateConversationParticipants(msg.conversationId);
  } else if (msg.subtype === "community-members") {
    invalidateCommunityMembers(msg.communityId);
  } else if (msg.subtype === "channel-members") {
    invalidateChannelMembers(msg.channelId);
  } else if (msg.subtype === "channel-room") {
    invalidateChannelRoomCache(msg.channelId);
  }
}

// Subscribe once per worker. Primary doesn't need to subscribe (it has no
// in-memory caches of its own — all the route handlers run in workers).
let subscribed = false;
function ensureSubscribed(): void {
  if (subscribed || !cluster.isWorker) return;
  subscribed = true;
  const sub = getRedisSubscriber();
  sub.subscribe(CACHE_INVALIDATE_CHANNEL).catch((err: Error) => {
    process.stdout.write(`[redis:sub:fail] ts=${Date.now()} channel=${CACHE_INVALIDATE_CHANNEL} err=${String(err?.message ?? err).slice(0, 200)}\n`);
  });
  sub.on("message", (channel: string, payload: string) => {
    if (channel !== CACHE_INVALIDATE_CHANNEL) return;
    try {
      applyInvalidation(JSON.parse(payload) as CacheInvalidationMsg);
    } catch (err) {
      process.stdout.write(`[redis:sub:parse-error] ts=${Date.now()} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }
  });
}
ensureSubscribed();

export function broadcastInvalidation(msg: CacheInvalidationMsg): void {
  applyInvalidation(msg); // apply locally immediately for read-your-writes consistency
  if (!cluster.isWorker) return;
  // Fire-and-forget publish. Redis disconnects shouldn't break the request path —
  // worst case is brief cache divergence across workers, which self-heals via TTL.
  getRedisPublisher().publish(CACHE_INVALIDATE_CHANNEL, JSON.stringify(msg)).catch(() => {});
}

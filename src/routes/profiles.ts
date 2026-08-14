import type { FastifyError, FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { randomUUID } from "crypto";
import { mkdir, writeFile, unlink } from "fs/promises";
import { join, extname } from "path";
import { db, searchDb } from "../db/index.js";
import { profile } from "../db/schema/profiles.js";
import { user } from "../db/schema/auth-schema.js";
import { communityMember } from "../db/schema/communities.js";
import { eq, and, inArray, ne, sql } from "drizzle-orm";
import { getPresence, setAway, setPresenceStatus } from "../services/presence.js";

const UPLOAD_DIR = join(process.cwd(), "uploads");
const AVATAR_DIR = join(UPLOAD_DIR, "avatars");
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

mkdir(AVATAR_DIR, { recursive: true }).catch(() => { });

export async function profileRoutes(app: FastifyInstance) {
  await app.register(multipart, {
    limits: { fileSize: 512 * 1024, files: 1 },
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.statusCode === 413 || error.code === "FST_REQ_FILE_TOO_LARGE") {
      return reply.code(413).send({ error: "Selected image is too large" });
    }
    const statusCode = error.statusCode || 500;
    if (statusCode >= 500) {
      const userId = (request as any).user?.id ?? "anon";
      process.stdout.write(`[error:500] ts=${Date.now()} method=${request.method} url=${request.url} user=${userId} msg=${String(error.message).slice(0, 200)}\nstack=${String(error.stack).slice(0, 1000)}\n`);
    }
    reply.code(statusCode).send({ error: error.message });
  });

  // Get current user's profile
  app.get("/api/profile", async (request, reply) => {
    const userId = request.user!.id;

    const [[p], [u]] = await Promise.all([
      db.select().from(profile).where(eq(profile.userId, userId)),
      db.select({ name: user.name, username: user.username }).from(user).where(eq(user.id, userId)),
    ]);

    return reply.send({
      id: userId,
      name: u?.name ?? null,
      username: u?.username ?? null,
      avatarUrl: p?.avatarUrl ?? null,
      isAway: p?.isAway ?? false,
      awayMessage: p?.awayMessage ?? null,
      presence: await getPresence(userId),
    });
  });

  // Update current user's display name (avatar uses POST /api/profile/avatar)
  app.patch<{
    Body: { name?: string; username?: string };
  }>("/api/profile", async (request, reply) => {
    const userId = request.user!.id;
    const { name, username } = request.body;

    if (!name?.trim() && !username?.trim()) {
      return reply.code(400).send({ error: "Nothing to update" });
    }

    // Fetch current username to check if it needs to be set (OAuth users only)
    const [currentUser] = await db
      .select({ name: user.name, username: user.username })
      .from(user)
      .where(eq(user.id, userId));

    const updates: { name?: string; username?: string } = {};
    if (name?.trim()) updates.name = name.trim();
    // Only allow setting username when it is currently null (OAuth first-time set)
    if (username?.trim() && !currentUser?.username) updates.username = username.trim();

    if (Object.keys(updates).length === 0) {
      return reply.code(400).send({ error: "Nothing to update" });
    }

    try {
      const [[p], presence] = await Promise.all([
        db.select().from(profile).where(eq(profile.userId, userId)),
        getPresence(userId),
        db.update(user).set(updates).where(eq(user.id, userId)),
      ]);
      return reply.send({
        id: userId,
        name: updates.name ?? currentUser?.name ?? null,
        username: updates.username ?? currentUser?.username ?? null,
        avatarUrl: p?.avatarUrl ?? null,
        isAway: p?.isAway ?? false,
        awayMessage: p?.awayMessage ?? null,
        presence,
      });
    } catch (e: any) {
      if (e.code === "23505" || e.cause?.code === "23505") {
        return reply.code(409).send({ error: "Username is already taken" });
      }
      throw e;
    }
  });

  // Upload avatar image
  app.post("/api/profile/avatar", async (request, reply) => {
    const userId = request.user!.id;

    let file;
    try {
      file = await request.file();
    } catch {
      return reply.code(413).send({ error: "Selected image is too large" });
    }
    if (!file) {
      return reply.code(400).send({ error: "No file uploaded" });
    }

    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      return reply
        .code(400)
        .send({ error: "Only .jpeg, .png, .gif, and .webp files are allowed" });
    }

    let buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply.code(413).send({ error: "Selected image is too large" });
    }
    const ext = extname(file.filename) || ".jpg";
    const fileKey = `avatars/${randomUUID()}${ext}`;
    const filePath = join(UPLOAD_DIR, fileKey);

    await writeFile(filePath, buffer);

    // Read old avatar URL before upsert
    const [existing] = await db
      .select({ avatarUrl: profile.avatarUrl })
      .from(profile)
      .where(eq(profile.userId, userId));

    // Upsert profile with new avatar URL
    const avatarUrl = `/api/uploads/${fileKey}`;
    await db
      .insert(profile)
      .values({ userId, avatarUrl })
      .onConflictDoUpdate({ target: profile.userId, set: { avatarUrl } });

    // Delete old avatar file AFTER DB commit succeeds
    if (existing?.avatarUrl?.startsWith("/api/uploads/")) {
      const oldKey = existing.avatarUrl.replace("/api/uploads/", "");
      unlink(join(UPLOAD_DIR, oldKey)).catch(() => { });
    }

    return reply.send({ avatarUrl });
  });

  // Delete avatar image
  app.delete("/api/profile/avatar", async (request, reply) => {
    const userId = request.user!.id;

    const [existing] = await db
      .select({ avatarUrl: profile.avatarUrl })
      .from(profile)
      .where(eq(profile.userId, userId));

    if (existing?.avatarUrl?.startsWith("/api/uploads/")) {
      const oldKey = existing.avatarUrl.replace("/api/uploads/", "");
      unlink(join(UPLOAD_DIR, oldKey)).catch(() => { });
    }

    await db
      .update(profile)
      .set({ avatarUrl: null })
      .where(eq(profile.userId, userId));

    return reply.send({ avatarUrl: null });
  });

  // Set away status
  app.patch<{
    Body: { isAway: boolean; awayMessage?: string };
  }>("/api/profile/away", async (request, reply) => {
    const userId = request.user!.id;
    const { isAway, awayMessage } = request.body;

    if (typeof isAway !== "boolean") {
      return reply.code(400).send({ error: "isAway must be a boolean" });
    }

    const values = {
      isAway,
      awayMessage: isAway ? (awayMessage ?? null) : null,
    };

    await db
      .insert(profile)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: profile.userId, set: values });

    // Update in-memory presence
    await setAway(userId, isAway, isAway ? (awayMessage ?? undefined) : undefined);

    return reply.send({
      isAway,
      awayMessage: isAway ? (awayMessage ?? null) : null,
      presence: await getPresence(userId),
    });
  });

  // Set presence status (online / idle / away) via REST
  app.patch<{
    Body: { status: "online" | "idle" | "away"; awayMessage?: string };
  }>("/api/profile/presence", async (request, reply) => {
    const userId = request.user!.id;
    const { status, awayMessage } = request.body;
    if (!["online", "idle", "away"].includes(status)) {
      return reply.code(400).send({ error: "status must be online, idle, or away" });
    }
    await setPresenceStatus(userId, status, awayMessage);
    return reply.send({ presence: status });
  });

  // Look up user by username, optionally scoped to a community
  app.get<{
    Querystring: { q: string; communityId?: string };
  }>("/api/users/search", async (request, reply) => {
    const { q, communityId } = request.query;
    if (!q || !q.trim()) {
      return reply.code(400).send({ error: "Search query is required" });
    }

    let userIds: string[] | null = null;
    if (communityId) {
      const members = await searchDb
        .select({ userId: communityMember.userId })
        .from(communityMember)
        .where(eq(communityMember.communityId, communityId));
      userIds = members.map((m) => m.userId);
      if (userIds.length === 0) return reply.send([]);
    }

    const qTrimmed = q.trim();
    const qLower = qTrimmed.toLowerCase();
    const conditions: any[] = [sql`lower(${user.username}) LIKE ${qLower + "%"}`];
    if (userIds) conditions.push(inArray(user.id, userIds));
    const results = await searchDb
      .select({ id: user.id, name: user.name, username: user.username, avatarUrl: profile.avatarUrl })
      .from(user)
      .leftJoin(profile, eq(profile.userId, user.id))
      .where(and(...conditions))
      .orderBy(
        sql`CASE WHEN lower(${user.username}) = ${qLower} THEN 0 ELSE 1 END`,
        user.username,
      )
      .limit(200);

    return reply.send(results);
  });

  // Get another user's profile
  app.get<{
    Params: { userId: string };
  }>("/api/users/:userId/profile", async (request, reply) => {
    const { userId } = request.params;

    const [[u], [p]] = await Promise.all([
      db.select({ id: user.id, name: user.name, username: user.username }).from(user).where(eq(user.id, userId)),
      db.select().from(profile).where(eq(profile.userId, userId)),
    ]);

    if (!u) {
      return reply.code(404).send({ error: "User not found" });
    }

    return reply.send({
      id: userId,
      name: u.name,
      username: u.username ?? null,
      avatarUrl: p?.avatarUrl ?? null,
      isAway: p?.isAway ?? false,
      awayMessage: p?.isAway ? (p?.awayMessage ?? null) : null,
      presence: await getPresence(userId),
    });
  });
}

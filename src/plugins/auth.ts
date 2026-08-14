import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { auth } from "../utils/auth.js";

interface SessionCacheEntry {
  session: typeof auth.$Infer.Session.session;
  user: typeof auth.$Infer.Session.user;
  expiry: number;
}

export const sessionCache = new Map<string, SessionCacheEntry>();
const SESSION_CACHE_TTL = 120_000; // 2 minutes
const MAX_SESSION_CACHE = 100_000;

export function getSessionToken(cookieHeader: string): string | null {
  const match = cookieHeader.match(/better-auth\.session_token=([^;]+)/);
  return match ? match[1]! : null;
}

export function lookupSessionCache(cookieHeader: string): SessionCacheEntry | undefined {
  const token = getSessionToken(cookieHeader);
  if (!token) return undefined;
  const entry = sessionCache.get(token);
  if (entry && Date.now() < entry.expiry) return entry;
  return undefined;
}

export function storeSessionCache(cookieHeader: string, session: SessionCacheEntry["session"], user: SessionCacheEntry["user"]): void {
  const token = getSessionToken(cookieHeader);
  if (!token) return;
  if (sessionCache.size >= MAX_SESSION_CACHE) {
    let toDelete = Math.floor(MAX_SESSION_CACHE * 0.1);
    for (const key of sessionCache.keys()) {
      if (toDelete-- <= 0) break;
      sessionCache.delete(key);
    }
  }
  sessionCache.set(token, { session, user, expiry: Date.now() + SESSION_CACHE_TTL });
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of sessionCache) {
    if (now > entry.expiry) sessionCache.delete(key);
  }
}, 60_000);

export const authPlugin = fp(async function authPlugin(app: FastifyInstance) {
  app.decorateRequest("session", null);
  app.decorateRequest("user", null);

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const cookie = request.headers.cookie;

      if (cookie) {
        const cached = lookupSessionCache(cookie);
        if (cached) {
          request.session = cached.session;
          request.user = cached.user;
          return;
        }
      }

      const headers = new Headers();
      if (cookie) {
        headers.set("cookie", cookie);
      }

      const session = await auth.api.getSession({
        headers,
      });

      if (!session) {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      request.session = session.session;
      request.user = session.user;

      if (cookie) {
        storeSessionCache(cookie, session.session, session.user);
      }
    } catch (err) {
      request.log.error(err, "Auth middleware error");
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });
});

declare module "fastify" {
  interface FastifyRequest {
    session: typeof auth.$Infer.Session.session | null;
    user: typeof auth.$Infer.Session.user | null;
  }
}

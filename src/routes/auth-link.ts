import type { FastifyInstance } from "fastify";
import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import { user, account } from "../db/schema/auth-schema.js";
import { auth } from "../utils/auth.js";
import { eq, and, ne } from "drizzle-orm";

export async function authLinkRoutes(app: FastifyInstance) {
  // Returns whether the current user is a freshly-created OAuth user
  // (i.e. they should be offered the chance to link to an existing account)
  app.get("/api/auth/is-new-oauth-user", async (request, reply) => {
    const userId = request.user!.id;
    const currentUser = request.user!;

    const ageMs = Date.now() - new Date(currentUser.createdAt).getTime();
    if (ageMs > 120_000) {
      return reply.send({ isNew: false });
    }

    // Check if they have a local credential account (means they registered locally)
    const credentialAccount = await db
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
      .then((r) => r[0]);

    return reply.send({ isNew: !credentialAccount });
  });

  // Merge the current (new OAuth) user into an existing account identified by username+password.
  // Moves all OAuth account links over and deletes the new duplicate user.
  app.post<{ Body: { username: string; password: string } }>(
    "/api/auth/merge-account",
    async (request, reply) => {
      const { username, password } = request.body;
      const currentUserId = request.user!.id;

      if (!username || !password) {
        return reply.code(400).send({ error: "username and password are required" });
      }

      // Verify existing account credentials via better-auth's username sign-in handler
      const baseUrl = process.env.BETTER_AUTH_URL || "http://localhost:8080";
      const signInReq = new Request(`${baseUrl}/api/auth/sign-in/username`, {
        method: "POST",
        headers: new Headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ username, password }),
      });
      const signInResponse = await auth.handler(signInReq);

      if (!signInResponse.ok) {
        return reply.code(401).send({ error: "Invalid username or password" });
      }

      const signInData = (await signInResponse.json()) as { user: { id: string } };
      const existingUserId = signInData.user.id;

      if (existingUserId === currentUserId) {
        return reply.code(400).send({ error: "Already the same account" });
      }

      // Move all OAuth accounts from the new user to the existing user
      const oauthAccounts = await db
        .select()
        .from(account)
        .where(and(eq(account.userId, currentUserId), ne(account.providerId, "credential")));

      for (const oauthAccount of oauthAccounts) {
        const conflict = await db
          .select({ id: account.id })
          .from(account)
          .where(
            and(
              eq(account.userId, existingUserId),
              eq(account.providerId, oauthAccount.providerId),
            ),
          )
          .then((r) => r[0]);

        if (conflict) {
          // Replace existing OAuth link with fresh tokens
          await db
            .update(account)
            .set({
              accountId: oauthAccount.accountId,
              accessToken: oauthAccount.accessToken,
              refreshToken: oauthAccount.refreshToken,
              idToken: oauthAccount.idToken,
              scope: oauthAccount.scope,
            })
            .where(eq(account.id, conflict.id));
          await db.delete(account).where(eq(account.id, oauthAccount.id));
        } else {
          await db
            .update(account)
            .set({ userId: existingUserId })
            .where(eq(account.id, oauthAccount.id));
        }
      }

      // Delete the new user — cascades sessions, accounts, profile, etc.
      await db.delete(user).where(eq(user.id, currentUserId));

      // Forward the sign-in cookies so the browser is now authenticated as the existing user
      signInResponse.headers.forEach((value: string, key: string) => {
        reply.header(key, value);
      });

      return reply.send({ success: true });
    },
  );

  // Get linked providers for the current user
  app.get("/api/auth/linked-accounts", async (request, reply) => {
    const userId = request.user!.id;

    const accounts = await db
      .select({ providerId: account.providerId })
      .from(account)
      .where(eq(account.userId, userId));

    const providers = accounts.map((a) => a.providerId);

    return reply.send({ providers });
  });

  // Set or change password for current user
  app.post<{ Body: { newPassword: string } }>(
    "/api/auth/set-password",
    async (request, reply) => {
      const userId = request.user!.id;
      const { newPassword } = request.body;

      if (!newPassword || newPassword.length < 6) {
        return reply.code(400).send({ error: "Password must be at least 6 characters" });
      }

      // Use BetterAuth's change-password or set-password internally
      const currentUser = request.user!;
      const baseUrl = process.env.BETTER_AUTH_URL || "http://localhost:8080";

      // Check if user already has a credential account
      const [credAccount] = await db
        .select({ id: account.id })
        .from(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, "credential")));

      if (credAccount) {
        // Update password via BetterAuth
        const headers = new Headers();
        const cookieHeader = request.headers.cookie;
        if (cookieHeader) headers.set("cookie", cookieHeader);
        headers.set("content-type", "application/json");

        const changeReq = new Request(`${baseUrl}/api/auth/change-password`, {
          method: "POST",
          headers,
          body: JSON.stringify({ newPassword, currentPassword: "" }),
        });

        // BetterAuth may not allow empty currentPassword; we'll handle below
        const changeRes = await auth.handler(changeReq);
        if (!changeRes.ok) {
          return reply.code(400).send({ error: "Failed to update password. You may need to provide your current password." });
        }

        return reply.send({ success: true });
      } else {
        // No credential account yet — create one directly.
        // Using better-auth's sign-up/email fails here because the email already
        // exists in the user table and accountLinking is disabled, so we insert
        // the credential account row directly instead.
        await db.insert(account).values({
          id: randomUUID(),
          accountId: userId,
          providerId: "credential",
          userId: userId,
          password: newPassword,
          createdAt: new Date(),
          updatedAt: new Date(),
        });

        return reply.send({ success: true });
      }
    },
  );
}

import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, signIn, authGet, authPost, app } from "./helpers.js";

describe("Auth & Accounts", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Sign Up", () => {
    it("should sign up with username + password and return 200 with user", async () => {
      const user = await createTestUser("authuser1", "authuser1@test.com", "password123");
      expect(user.userId).toBeDefined();
      expect(user.cookie).toBeTruthy();
    });

    it("should reject duplicate email on sign up", async () => {
      // First user already created above with authuser1@test.com
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: {
          name: "authuser1dup",
          email: "authuser1@test.com",
          password: "password123",
          username: "authuser1dup",
        },
      });
      // BetterAuth returns a non-200 or an error body for duplicate email
      const body = JSON.parse(res.body);
      // Either status is not 200, or body contains an error
      expect(res.statusCode === 200 && body.user?.id).toBeFalsy();
    });
  });

  describe("Sign In", () => {
    it("should sign in with email/password and return session cookie", async () => {
      const user = await createTestUser("signinuser", "signinuser@test.com", "mypassword");
      const result = await signIn("signinuser@test.com", "mypassword");
      expect(result.cookie).toBeTruthy();
      expect(result.body.user || result.body.session).toBeTruthy();
    });

    it("should return error with wrong password", async () => {
      await createTestUser("wrongpwuser", "wrongpw@test.com", "correctpassword");
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email: "wrongpw@test.com", password: "wrongpassword" },
      });
      // BetterAuth should not return a valid session
      const body = JSON.parse(res.body);
      const hasSession = body.user?.id || body.session?.id;
      if (res.statusCode === 200) {
        // If status is 200, body should indicate failure
        expect(hasSession).toBeFalsy();
      } else {
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
      }
    });
  });

  describe("Protected Routes", () => {
    it("should return 401 for GET /api/profile without cookie", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/profile",
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("Linked Accounts", () => {
    it("should return providers list for authenticated user", async () => {
      const user = await createTestUser("linkeduser", "linked@test.com", "password123");
      const res = await authGet("/api/auth/linked-accounts", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.providers).toBeDefined();
      expect(Array.isArray(body.providers)).toBe(true);
      // Should have at least the "credential" provider from email sign-up
      expect(body.providers).toContain("credential");
    });
  });

  describe("Multiple Sessions", () => {
    it("should allow signing in twice and both cookies work", async () => {
      const user = await createTestUser("multisess", "multisess@test.com", "password123");

      // Sign in a second time to get a second session cookie
      const session2 = await signIn("multisess@test.com", "password123");
      expect(session2.cookie).toBeTruthy();

      // Both cookies should work for protected routes
      const res1 = await authGet("/api/profile", user.cookie);
      expect(res1.statusCode).toBe(200);

      const res2 = await authGet("/api/profile", session2.cookie);
      expect(res2.statusCode).toBe(200);
    });

    it("should not affect other session when signing out one", async () => {
      const user = await createTestUser("signouttest", "signout@test.com", "password123");

      // Create a second session
      const session2 = await signIn("signout@test.com", "password123");

      // Sign out the first session
      await authPost("/api/auth/sign-out", user.cookie);

      // Second session should still work
      const res = await authGet("/api/profile", session2.cookie);
      expect(res.statusCode).toBe(200);
    });
  });
});

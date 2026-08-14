import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, authGet, authPost, authPatch, authDelete, app } from "./helpers.js";

// Minimal 1x1 red PNG
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

// A large buffer that exceeds the 512KB avatar limit
const OVERSIZED_BUFFER = Buffer.alloc(600 * 1024, 0xff);

const boundary = "----testboundary";

function buildMultipart(
  fieldName: string,
  filename: string,
  contentType: string,
  fileBuffer: Buffer,
): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
    fileBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
}

describe("Profile & Presence", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Get Profile", () => {
    it("should return name matching username", async () => {
      const user = await createTestUser("profuser1", "profuser1@test.com", "password123");
      const res = await authGet("/api/profile", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("profuser1");
      expect(body.id).toBe(user.userId);
    });
  });

  describe("Update Username", () => {
    it("should update username via PATCH /api/profile", async () => {
      const user = await createTestUser("nameupdate", "nameupdate@test.com", "password123");
      const res = await authPatch("/api/profile", user.cookie, {
        name: "newusername",
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("newusername");

      // Verify the update persisted
      const getRes = await authGet("/api/profile", user.cookie);
      const getBody = JSON.parse(getRes.body);
      expect(getBody.name).toBe("newusername");
    });
  });

  describe("Display Name Uniqueness", () => {
    it("should allow duplicate display names (display name is not a unique identifier)", async () => {
      const user1 = await createTestUser("uniquename1", "uniquename1@test.com", "password123");
      const user2 = await createTestUser("uniquename2", "uniquename2@test.com", "password123");

      // Set display name for user1
      await authPatch("/api/profile", user1.cookie, {
        name: "SharedDisplayName",
      });

      // user2 can also set the same display name — display names are not unique
      const res = await authPatch("/api/profile", user2.cookie, {
        name: "SharedDisplayName",
      });
      expect(res.statusCode).toBe(200);
    });
  });

  describe("Avatar Upload", () => {
    it("should upload avatar via POST /api/profile/avatar", async () => {
      const user = await createTestUser("avataruser", "avataruser@test.com", "password123");
      const body = buildMultipart("avatar", "test.png", "image/png", PNG_1x1);

      const res = await app.inject({
        method: "POST",
        url: "/api/profile/avatar",
        headers: {
          cookie: user.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(200);
      const resBody = JSON.parse(res.body);
      expect(resBody.avatarUrl).toBeDefined();
      expect(resBody.avatarUrl).toContain("/api/uploads/avatars/");
    });

    it("should reject oversized avatar with 413", async () => {
      const user = await createTestUser("bigavatar", "bigavatar@test.com", "password123");
      const body = buildMultipart("avatar", "big.png", "image/png", OVERSIZED_BUFFER);

      const res = await app.inject({
        method: "POST",
        url: "/api/profile/avatar",
        headers: {
          cookie: user.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(413);
    });

    it("should reject invalid file type with 400", async () => {
      const user = await createTestUser("badtype", "badtype@test.com", "password123");
      const body = buildMultipart("avatar", "test.txt", "text/plain", Buffer.from("hello"));

      const res = await app.inject({
        method: "POST",
        url: "/api/profile/avatar",
        headers: {
          cookie: user.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe("Delete Avatar", () => {
    it("should delete avatar and return avatarUrl null", async () => {
      const user = await createTestUser("delavatar", "delavatar@test.com", "password123");

      // Upload an avatar first
      const uploadBody = buildMultipart("avatar", "test.png", "image/png", PNG_1x1);
      await app.inject({
        method: "POST",
        url: "/api/profile/avatar",
        headers: {
          cookie: user.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: uploadBody,
      });

      // Delete it
      const res = await authDelete("/api/profile/avatar", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.avatarUrl).toBeNull();

      // Verify profile reflects the change
      const profileRes = await authGet("/api/profile", user.cookie);
      const profileBody = JSON.parse(profileRes.body);
      expect(profileBody.avatarUrl).toBeNull();
    });
  });

  describe("Away Status", () => {
    it("should set away status with message", async () => {
      const user = await createTestUser("awayuser", "awayuser@test.com", "password123");
      const res = await authPatch("/api/profile/away", user.cookie, {
        isAway: true,
        awayMessage: "On vacation",
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.isAway).toBe(true);
      expect(body.awayMessage).toBe("On vacation");
    });

    it("should clear away status", async () => {
      const user = await createTestUser("clearaway", "clearaway@test.com", "password123");

      // Set away first
      await authPatch("/api/profile/away", user.cookie, {
        isAway: true,
        awayMessage: "BRB",
      });

      // Clear away
      const res = await authPatch("/api/profile/away", user.cookie, {
        isAway: false,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.isAway).toBe(false);
      expect(body.awayMessage).toBeNull();
    });
  });

  describe("Other User Profile", () => {
    it("should get another user's profile via GET /api/users/:userId/profile", async () => {
      const user1 = await createTestUser("viewer", "viewer@test.com", "password123");
      const user2 = await createTestUser("target", "target@test.com", "password123");

      const res = await authGet(`/api/users/${user2.userId}/profile`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.id).toBe(user2.userId);
      expect(body.name).toBe("target");
    });
  });

  describe("User Search", () => {
    it("should return array of matches by username prefix", async () => {
      const user = await createTestUser("searchable_person", "searchable@test.com", "password123");
      const searcher = await createTestUser("searcher", "searcher@test.com", "password123");

      const res = await authGet("/api/users/search?q=searchable_person", searcher.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThan(0);
      expect(body[0].id).toBe(user.userId);
      expect(body[0].username).toBe("searchable_person");
    });

    it("should return empty array for non-existent username", async () => {
      const searcher = await createTestUser("searcher2", "searcher2@test.com", "password123");
      const res = await authGet("/api/users/search?q=doesnotexist_xyz", searcher.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(0);
    });

    it("should scope search to community", async () => {
      const owner = await createTestUser("scopeowner", "scopeowner@test.com", "password123");
      const member = await createTestUser("scopemember", "scopemember@test.com", "password123");
      const outsider = await createTestUser("scopeoutsider", "scopeoutsider@test.com", "password123");

      // Create community
      const commRes = await authPost("/api/communities", owner.cookie, { name: "Scope Community" });
      const community = JSON.parse(commRes.body);

      // Member joins the community
      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      // Search for member scoped to the community — should be found
      const memberRes = await authGet(
        `/api/users/search?q=scopemember&communityId=${community.id}`,
        owner.cookie,
      );
      expect(memberRes.statusCode).toBe(200);
      const memberBody = JSON.parse(memberRes.body);
      expect(Array.isArray(memberBody)).toBe(true);
      expect(memberBody.length).toBeGreaterThan(0);
      expect(memberBody[0].id).toBe(member.userId);

      // Search for outsider scoped to the community — should NOT be found
      const outsiderRes = await authGet(
        `/api/users/search?q=scopeoutsider&communityId=${community.id}`,
        owner.cookie,
      );
      expect(outsiderRes.statusCode).toBe(200);
      const outsiderBody = JSON.parse(outsiderRes.body);
      expect(Array.isArray(outsiderBody)).toBe(true);
      expect(outsiderBody.length).toBe(0);
    });
  });

  describe("Presence Defaults", () => {
    it("should default to offline for users with no socket", async () => {
      const user = await createTestUser("offlineuser", "offlineuser@test.com", "password123");
      const res = await authGet("/api/profile", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.presence).toBe("offline");
    });
  });
});

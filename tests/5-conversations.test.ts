import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, authGet, authPost, authPatch, app } from "./helpers.js";

describe("Conversations", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Create 1-on-1", () => {
    it("should create a 1-on-1 conversation with 1 participantId and isGroup false", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const res = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.isGroup).toBe(false);
    });
  });

  describe("Reuse existing 1-on-1", () => {
    it("should reuse existing 1-on-1 for the same pair and return existing: true", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const res1 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      expect(res1.statusCode).toBe(201);
      const body1 = JSON.parse(res1.body);

      // Create again with same pair
      const res2 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const body2 = JSON.parse(res2.body);

      expect(body2.existing).toBe(true);
      expect(body2.id).toBe(body1.id);
    });
  });

  describe("Create group", () => {
    it("should create a group conversation with 2+ participantIds and isGroup true", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const res = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId, user3.userId],
        isGroup: true,
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.isGroup).toBe(true);
    });
  });

  describe("Create group explicitly with 1 participant + isGroup: true", () => {
    it("should create a group even with 1 participantId when isGroup is true", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const res = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.isGroup).toBe(true);
    });
  });

  describe("Group always creates new", () => {
    it("should create different group ids for the same people twice", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const res1 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId, user3.userId],
        isGroup: true,
      });
      const body1 = JSON.parse(res1.body);

      const res2 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId, user3.userId],
        isGroup: true,
      });
      const body2 = JSON.parse(res2.body);

      expect(body1.id).not.toBe(body2.id);
    });
  });

  describe("List conversations", () => {
    it("should list conversations sorted by most recent message", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      // Create two conversations
      const res1 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv1 = JSON.parse(res1.body);

      const res2 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user3.userId],
      });
      const conv2 = JSON.parse(res2.body);

      // Send a message to conv1 first
      await authPost(`/api/conversations/${conv1.id}/messages`, user1.cookie, {
        content: "Hello in conv1",
      });

      // Then send a message to conv2 (more recent)
      await authPost(`/api/conversations/${conv2.id}/messages`, user1.cookie, {
        content: "Hello in conv2",
      });

      // List conversations - conv2 should be first (most recent message)
      const listRes = await authGet("/api/conversations", user1.cookie);
      expect(listRes.statusCode).toBe(200);
      const list = JSON.parse(listRes.body);

      expect(list.length).toBeGreaterThanOrEqual(2);
      const idx1 = list.findIndex((c: any) => c.id === conv1.id);
      const idx2 = list.findIndex((c: any) => c.id === conv2.id);
      expect(idx2).toBeLessThan(idx1); // conv2 should come before conv1

      // Now send a message to conv1, making it the most recent
      await authPost(`/api/conversations/${conv1.id}/messages`, user1.cookie, {
        content: "Newer message in conv1",
      });

      const listRes2 = await authGet("/api/conversations", user1.cookie);
      const list2 = JSON.parse(listRes2.body);
      const idx1b = list2.findIndex((c: any) => c.id === conv1.id);
      const idx2b = list2.findIndex((c: any) => c.id === conv2.id);
      expect(idx1b).toBeLessThan(idx2b); // conv1 should now come first
    });
  });

  describe("Get conversation details", () => {
    it("should return conversation with participants", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(createRes.body);

      const getRes = await authGet(`/api/conversations/${conv.id}`, user1.cookie);
      expect(getRes.statusCode).toBe(200);
      const body = JSON.parse(getRes.body);

      expect(body.id).toBe(conv.id);
      expect(body.participants).toBeDefined();
      expect(Array.isArray(body.participants)).toBe(true);

      const participantUserIds = body.participants.map((p: any) => p.userId);
      expect(participantUserIds).toContain(user1.userId);
      expect(participantUserIds).toContain(user2.userId);
    });
  });

  describe("Non-participant access", () => {
    it("should return 403 when a non-participant tries to view a conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const outsider = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(createRes.body);

      const getRes = await authGet(`/api/conversations/${conv.id}`, outsider.cookie);
      expect(getRes.statusCode).toBe(403);
    });
  });

  describe("Invite to group", () => {
    it("should allow any participant to invite to a group conversation with 201", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      // user2 invites user3
      const inviteRes = await authPost(`/api/conversations/${conv.id}/invite`, user2.cookie, {
        userId: user3.userId,
      });
      expect(inviteRes.statusCode).toBe(201);

      // Verify user3 is now a participant
      const getRes = await authGet(`/api/conversations/${conv.id}`, user3.cookie);
      expect(getRes.statusCode).toBe(200);
    });
  });

  describe("Can't invite to 1-on-1", () => {
    it("should return 400 when inviting to a 1-on-1 conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(createRes.body);

      const inviteRes = await authPost(`/api/conversations/${conv.id}/invite`, user1.cookie, {
        userId: user3.userId,
      });
      expect(inviteRes.statusCode).toBe(400);
    });
  });

  describe("Already participant", () => {
    it("should return 409 when inviting someone who is already a participant", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      const inviteRes = await authPost(`/api/conversations/${conv.id}/invite`, user1.cookie, {
        userId: user2.userId,
      });
      expect(inviteRes.statusCode).toBe(409);
    });
  });

  describe("Rename group", () => {
    it("should rename a group conversation and verify name updated", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      const patchRes = await authPatch(`/api/conversations/${conv.id}`, user1.cookie, {
        name: "My Group Chat",
      });
      expect(patchRes.statusCode).toBe(200);
      const updated = JSON.parse(patchRes.body);
      expect(updated.name).toBe("My Group Chat");

      // Verify via GET
      const getRes = await authGet(`/api/conversations/${conv.id}`, user1.cookie);
      const fetched = JSON.parse(getRes.body);
      expect(fetched.name).toBe("My Group Chat");
    });
  });

  describe("Can't rename 1-on-1", () => {
    it("should return 400 when renaming a 1-on-1 conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(createRes.body);

      const patchRes = await authPatch(`/api/conversations/${conv.id}`, user1.cookie, {
        name: "Renamed DM",
      });
      expect(patchRes.statusCode).toBe(400);
    });
  });

  describe("Leave group", () => {
    it("should allow a participant to leave a group conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId, user3.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      const leaveRes = await authPost(`/api/conversations/${conv.id}/leave`, user2.cookie);
      expect(leaveRes.statusCode).toBe(200);

      // user2 should no longer be able to view the conversation
      const getRes = await authGet(`/api/conversations/${conv.id}`, user2.cookie);
      expect(getRes.statusCode).toBe(403);
    });
  });

  describe("Can't leave 1-on-1", () => {
    it("should return 400 when trying to leave a 1-on-1 conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(createRes.body);

      const leaveRes = await authPost(`/api/conversations/${conv.id}/leave`, user1.cookie);
      expect(leaveRes.statusCode).toBe(400);
    });
  });

  describe("Last participant leaves", () => {
    it("should delete the conversation when the last participant leaves", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      // user1 leaves
      await authPost(`/api/conversations/${conv.id}/leave`, user1.cookie);
      // user2 leaves (last participant)
      await authPost(`/api/conversations/${conv.id}/leave`, user2.cookie);

      // Conversation should be deleted, both get 403 (not a participant) or 404
      const getRes = await authGet(`/api/conversations/${conv.id}`, user1.cookie);
      expect([403, 404]).toContain(getRes.statusCode);
    });
  });

  describe("New group with same people after deletion", () => {
    it("should create a fresh conversation with empty history after deletion", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      // Create group and send a message
      const createRes1 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv1 = JSON.parse(createRes1.body);

      await authPost(`/api/conversations/${conv1.id}/messages`, user1.cookie, {
        content: "Old message",
      });

      // Both leave so the conversation is deleted
      await authPost(`/api/conversations/${conv1.id}/leave`, user1.cookie);
      await authPost(`/api/conversations/${conv1.id}/leave`, user2.cookie);

      // Create a new group with the same people
      const createRes2 = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv2 = JSON.parse(createRes2.body);
      expect(conv2.id).not.toBe(conv1.id);

      // New conversation should have no messages
      const msgRes = await authGet(`/api/conversations/${conv2.id}/messages`, user1.cookie);
      expect(msgRes.statusCode).toBe(200);
      const messages = JSON.parse(msgRes.body);
      expect(messages.length).toBe(0);
    });
  });

  describe("Full message history for new participants", () => {
    it("should allow invited users to see old messages", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      // Send messages before user3 joins
      await authPost(`/api/conversations/${conv.id}/messages`, user1.cookie, {
        content: "Message before invite",
      });
      await authPost(`/api/conversations/${conv.id}/messages`, user2.cookie, {
        content: "Another old message",
      });

      // Invite user3
      await authPost(`/api/conversations/${conv.id}/invite`, user1.cookie, {
        userId: user3.userId,
      });

      // user3 should see the old messages
      const msgRes = await authGet(`/api/conversations/${conv.id}/messages`, user3.cookie);
      expect(msgRes.statusCode).toBe(200);
      const messages = JSON.parse(msgRes.body);
      expect(messages.length).toBe(2);
      const contents = messages.map((m: any) => m.content);
      expect(contents).toContain("Message before invite");
      expect(contents).toContain("Another old message");
    });
  });

  describe("Conversation members list with presence", () => {
    it("should return members list with presence info", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const createRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
        isGroup: true,
      });
      const conv = JSON.parse(createRes.body);

      const membersRes = await authGet(`/api/conversations/${conv.id}/members`, user1.cookie);
      expect(membersRes.statusCode).toBe(200);
      const members = JSON.parse(membersRes.body);

      expect(Array.isArray(members)).toBe(true);
      expect(members.length).toBe(2);

      for (const member of members) {
        expect(member.userId).toBeDefined();
        expect(member.name).toBeDefined();
        expect(member.presence).toBeDefined();
        expect(["online", "idle", "away", "offline"]).toContain(member.presence);
      }

      const memberIds = members.map((m: any) => m.userId);
      expect(memberIds).toContain(user1.userId);
      expect(memberIds).toContain(user2.userId);
    });
  });
});

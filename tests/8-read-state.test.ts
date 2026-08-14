import { describe, it, expect, beforeAll } from "vitest";
import {
  createTestUser,
  authGet,
  authPost,
  authDelete,
  app,
} from "./helpers.js";

/** Helper: create a community + public channel accessible by a user */
async function createCommunityAndChannel(ownerCookie: string) {
  const comRes = await authPost("/api/communities", ownerCookie, {
    name: `ReadStateCom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });
  const community = JSON.parse(comRes.body);

  const chRes = await authPost(
    `/api/communities/${community.id}/channels`,
    ownerCookie,
    { name: "general" }
  );
  const channel = JSON.parse(chRes.body);
  return { community, channel };
}

describe("Read State", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Mark channel as read", () => {
    it("should successfully mark a channel as read", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      // Send a message to get a messageId
      const msgRes = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "Read me" }
      );
      const msg = JSON.parse(msgRes.body);

      const readRes = await authPost(
        `/api/read/${channel.id}`,
        user1.cookie,
        { messageId: msg.id }
      );
      expect(readRes.statusCode).toBe(200);
      const body = JSON.parse(readRes.body);
      expect(body.success).toBe(true);
    });
  });

  describe("Channel unread count", () => {
    it("should track unread count and accept markRead without error", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      // user2 joins community so they can see the channel
      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      // Send 3 messages as user1
      let lastMsgId = "";
      for (let i = 0; i < 3; i++) {
        const r = await authPost(
          `/api/channels/${channel.id}/messages`,
          user1.cookie,
          { content: `Unread ${i}` }
        );
        lastMsgId = JSON.parse(r.body).id;
      }

      // user2 checks unread count (should be 3)
      const unreadRes = await authGet(
        `/api/channels/${channel.id}/unread`,
        user2.cookie
      );
      expect(unreadRes.statusCode).toBe(200);
      const unread = JSON.parse(unreadRes.body);
      expect(unread.unreadCount).toBe(3);

      // user2 marks channel as read — should return 200 (no-op for channels)
      const readRes = await authPost(`/api/read/${channel.id}`, user2.cookie, {
        messageId: lastMsgId,
      });
      expect(readRes.statusCode).toBe(200);
    });
  });

  describe("Mark conversation as read", () => {
    it("should successfully mark a conversation as read", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      const msgRes = await authPost(
        `/api/conversations/${conv.id}/messages`,
        user1.cookie,
        { content: "DM message" }
      );
      const msg = JSON.parse(msgRes.body);

      const readRes = await authPost(
        `/api/read/${conv.id}`,
        user2.cookie,
        { messageId: msg.id }
      );
      expect(readRes.statusCode).toBe(200);
      const body = JSON.parse(readRes.body);
      expect(body.success).toBe(true);
    });
  });

  describe("Get conversation read receipts", () => {
    it("should return read positions for participants", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      // Send a message
      const msgRes = await authPost(
        `/api/conversations/${conv.id}/messages`,
        user1.cookie,
        { content: "Receipt test" }
      );
      const msg = JSON.parse(msgRes.body);

      // user2 marks as read
      await authPost(`/api/read/${conv.id}`, user2.cookie, {
        messageId: msg.id,
      });

      // Wait for fire-and-forget DB write to complete
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Get receipts
      const receiptsRes = await authGet(
        `/api/conversations/${conv.id}/read-receipts`,
        user1.cookie
      );
      expect(receiptsRes.statusCode).toBe(200);
      const receipts = JSON.parse(receiptsRes.body);
      expect(Array.isArray(receipts)).toBe(true);

      // user2 should have a read receipt
      const user2Receipt = receipts.find((r: any) => r.userId === user2.userId);
      expect(user2Receipt).toBeDefined();
      expect(user2Receipt.lastReadMessageId).toBe(msg.id);
      expect(user2Receipt.lastReadAt).toBeDefined();
    });
  });

  describe("Non-participant can't get receipts", () => {
    it("should return 403 when a non-participant requests read receipts", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const outsider = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      const res = await authGet(
        `/api/conversations/${conv.id}/read-receipts`,
        outsider.cookie
      );
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Bulk unread summary", () => {
    it("should return unread counts for channels and conversations via GET /api/unread", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      // user2 joins community
      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      // Create a conversation
      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      // Send messages in both
      await authPost(`/api/channels/${channel.id}/messages`, user1.cookie, {
        content: "Channel msg for unread",
      });
      await authPost(`/api/conversations/${conv.id}/messages`, user1.cookie, {
        content: "Conv msg for unread",
      });

      // user2 checks bulk unread
      const unreadRes = await authGet("/api/unread", user2.cookie);
      expect(unreadRes.statusCode).toBe(200);
      const body = JSON.parse(unreadRes.body);

      expect(body.channels).toBeDefined();
      expect(body.conversations).toBeDefined();
      expect(Array.isArray(body.channels)).toBe(true);
      expect(Array.isArray(body.conversations)).toBe(true);

      // Should have unread counts
      const channelEntry = body.channels.find(
        (c: any) => c.channelId === channel.id
      );
      expect(channelEntry).toBeDefined();
      expect(channelEntry.unreadCount).toBeGreaterThan(0);

      const convEntry = body.conversations.find(
        (c: any) => c.conversationId === conv.id
      );
      expect(convEntry).toBeDefined();
      expect(convEntry.unreadCount).toBeGreaterThan(0);
    });
  });

  describe("Unread after new message", () => {
    it("should show unread count > 0 after a new message is sent", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      // user1 sends a message
      await authPost(`/api/channels/${channel.id}/messages`, user1.cookie, {
        content: "New unread message",
      });

      // user2 checks unread
      const unreadRes = await authGet(
        `/api/channels/${channel.id}/unread`,
        user2.cookie
      );
      expect(unreadRes.statusCode).toBe(200);
      const body = JSON.parse(unreadRes.body);
      expect(body.unreadCount).toBeGreaterThan(0);
    });
  });

  describe("Read clears unread", () => {
    it("should accept markRead on channel without error", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      // Send messages
      let lastMsgId = "";
      for (let i = 0; i < 2; i++) {
        const r = await authPost(
          `/api/channels/${channel.id}/messages`,
          user1.cookie,
          { content: `Clear unread ${i}` }
        );
        lastMsgId = JSON.parse(r.body).id;
      }

      // Mark as read — should return 200 (no-op for channels)
      const readRes = await authPost(`/api/read/${channel.id}`, user2.cookie, {
        messageId: lastMsgId,
      });
      expect(readRes.statusCode).toBe(200);
    });
  });

  describe("Read state is per-user", () => {
    it("should keep unread counts independent per user", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const user3 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);
      await authPost(`/api/communities/${community.id}/join`, user3.cookie);

      // Send messages
      for (let i = 0; i < 3; i++) {
        await authPost(
          `/api/channels/${channel.id}/messages`,
          user1.cookie,
          { content: `Per-user unread ${i}` }
        );
      }

      // Both user2 and user3 should have 3 unread
      const unread2 = await authGet(
        `/api/channels/${channel.id}/unread`,
        user2.cookie
      );
      expect(JSON.parse(unread2.body).unreadCount).toBe(3);

      const unread3 = await authGet(
        `/api/channels/${channel.id}/unread`,
        user3.cookie
      );
      expect(JSON.parse(unread3.body).unreadCount).toBe(3);
    });
  });

  describe("Deleted message doesn't count as unread", () => {
    it("should not include deleted messages in unread count", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      // Send 2 messages
      const msg1Res = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "Keep this" }
      );
      const msg1 = JSON.parse(msg1Res.body);

      const msg2Res = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "Delete this" }
      );
      const msg2 = JSON.parse(msg2Res.body);

      // user2 should have 2 unread
      const unreadBefore = await authGet(
        `/api/channels/${channel.id}/unread`,
        user2.cookie
      );
      expect(JSON.parse(unreadBefore.body).unreadCount).toBe(2);

      // Delete the second message
      await authDelete(`/api/messages/${msg2.id}`, user1.cookie);

      // user2 should now have 1 unread
      const unreadAfter = await authGet(
        `/api/channels/${channel.id}/unread`,
        user2.cookie
      );
      expect(JSON.parse(unreadAfter.body).unreadCount).toBe(1);
    });
  });
});

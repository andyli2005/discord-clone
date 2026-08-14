import { describe, it, expect, beforeAll } from "vitest";
import {
  createTestUser,
  authGet,
  authPost,
  authPatch,
  authDelete,
  app,
} from "./helpers.js";

async function setupCommunityWithChannels(ownerCookie: string) {
  const comRes = await authPost("/api/communities", ownerCookie, {
    name: `SearchCom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });
  const community = JSON.parse(comRes.body);

  const pubRes = await authPost(
    `/api/communities/${community.id}/channels`,
    ownerCookie,
    { name: "public-chan" }
  );
  const publicChannel = JSON.parse(pubRes.body);

  const privRes = await authPost(
    `/api/communities/${community.id}/channels`,
    ownerCookie,
    { name: "private-chan", isPrivate: true }
  );
  const privateChannel = JSON.parse(privRes.body);

  return { community, publicChannel, privateChannel };
}

describe("Search", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Full-text search in community finds messages", () => {
    it("should find messages matching the query", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const uniqueWord = `findme${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `This is a ${uniqueWord} message` });
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: "This is unrelated content" });

      const res = await authGet(`/api/search?q=${uniqueWord}&communityId=${community.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.every((r: any) => r.content.includes(uniqueWord))).toBe(true);
    });
  });

  describe("Community search includes public channels", () => {
    it("should find messages in public channels of the community", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `pubsearch${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `Public ${keyword} here` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].channelId).toBe(publicChannel.id);
    });
  });

  describe("Community search includes accessible private channels", () => {
    it("should find messages in private channels the user is a member of", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, privateChannel } = await setupCommunityWithChannels(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);
      await authPost(`/api/channels/${privateChannel.id}/members`, user1.cookie, { userId: user2.userId });

      const keyword = `privsearch${Date.now()}`;
      await authPost(`/api/channels/${privateChannel.id}/messages`, user1.cookie, { content: `Private ${keyword} content` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user2.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].channelId).toBe(privateChannel.id);
    });
  });

  describe("Community search excludes inaccessible private channels", () => {
    it("should not find messages in private channels the user is not a member of", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, privateChannel } = await setupCommunityWithChannels(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      const keyword = `excluded${Date.now()}`;
      await authPost(`/api/channels/${privateChannel.id}/messages`, user1.cookie, { content: `Secret ${keyword} stuff` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user2.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(0);
    });
  });

  describe("Search in conversation (DM)", () => {
    it("should find messages in a conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, { participantIds: [user2.userId] });
      const conv = JSON.parse(convRes.body);

      const keyword = `dmsearch${Date.now()}`;
      await authPost(`/api/conversations/${conv.id}/messages`, user1.cookie, { content: `Hey ${keyword} world` });

      const res = await authGet(`/api/search?q=${keyword}&conversationId=${conv.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].conversationId).toBe(conv.id);
    });
  });

  describe("Non-participant can't search conversation", () => {
    it("should return 403 when a non-participant searches a conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const outsider = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, { participantIds: [user2.userId] });
      const conv = JSON.parse(convRes.body);

      const res = await authGet(`/api/search?q=anything&conversationId=${conv.id}`, outsider.cookie);
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Filter by author", () => {
    it("should only return messages from the specified author", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      const keyword = `authfilter${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} from user1` });
      await authPost(`/api/channels/${publicChannel.id}/messages`, user2.cookie, { content: `${keyword} from user2` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}&authorId=${user1.userId}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].authorId).toBe(user1.userId);
    });
  });

  describe("Filter by time range (after)", () => {
    it("should only return messages created after the given timestamp", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `afterfilter${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} old message` });

      await new Promise((r) => setTimeout(r, 10));
      const afterTs = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 50));

      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} new message` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}&after=${encodeURIComponent(afterTs)}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].content).toContain("new message");
    });
  });

  describe("Filter by time range (before)", () => {
    it("should only return messages created before the given timestamp", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `beforefilter${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} earlier` });

      await new Promise((r) => setTimeout(r, 50));
      const beforeTs = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 50));

      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} later` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}&before=${encodeURIComponent(beforeTs)}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].content).toContain("earlier");
    });
  });

  describe("Results newest-first", () => {
    it("should return results ordered by createdAt descending", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `ordertest${Date.now()}`;
      for (let i = 1; i <= 3; i++) {
        await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} msg ${i}` });
      }

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(3);

      for (let i = 0; i < results.length - 1; i++) {
        expect(new Date(results[i].createdAt).getTime()).toBeGreaterThanOrEqual(new Date(results[i + 1].createdAt).getTime());
      }
    });
  });

  describe("Search reflects edits", () => {
    it("should find a message by its edited content", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const originalKeyword = `origkw${Date.now()}`;
      const editedKeyword = `editedkw${Date.now()}`;

      const sendRes = await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${originalKeyword} text` });
      const msg = JSON.parse(sendRes.body);

      await authPatch(`/api/messages/${msg.id}`, user1.cookie, { content: `${editedKeyword} text` });

      const editedRes = await authGet(`/api/search?q=${editedKeyword}&communityId=${community.id}`, user1.cookie);
      const editedResults = JSON.parse(editedRes.body);
      expect(editedResults.length).toBe(1);
      expect(editedResults[0].id).toBe(msg.id);

      const origRes = await authGet(`/api/search?q=${originalKeyword}&communityId=${community.id}`, user1.cookie);
      const origResults = JSON.parse(origRes.body);
      expect(origResults.length).toBe(0);
    });
  });

  describe("Search reflects deletions", () => {
    it("should not find a deleted message", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `deletesearch${Date.now()}`;
      const sendRes = await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} will be deleted` });
      const msg = JSON.parse(sendRes.body);

      await authDelete(`/api/messages/${msg.id}`, user1.cookie);

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user1.cookie);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(0);
    });
  });

  describe("Results include jump info", () => {
    it("should include id, channelId, content, and timestamps in results", async () => {
      const user1 = await createTestUser();
      const { community, publicChannel } = await setupCommunityWithChannels(user1.cookie);

      const keyword = `jumpinfo${Date.now()}`;
      await authPost(`/api/channels/${publicChannel.id}/messages`, user1.cookie, { content: `${keyword} jump test` });

      const res = await authGet(`/api/search?q=${keyword}&communityId=${community.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);

      const result = results[0];
      expect(result.id).toBeDefined();
      expect(result.channelId).toBe(publicChannel.id);
      expect(result.content).toContain(keyword);
      expect(result.createdAt).toBeDefined();
      expect(result.updatedAt).toBeDefined();
      expect(result.authorId).toBe(user1.userId);
    });

    it("should include conversationId for conversation messages", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, { participantIds: [user2.userId] });
      const conv = JSON.parse(convRes.body);

      const keyword = `convjump${Date.now()}`;
      await authPost(`/api/conversations/${conv.id}/messages`, user1.cookie, { content: `${keyword} convo msg` });

      const res = await authGet(`/api/search?q=${keyword}&conversationId=${conv.id}`, user1.cookie);
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body);
      expect(results.length).toBe(1);
      expect(results[0].conversationId).toBe(conv.id);
      expect(results[0].id).toBeDefined();
      expect(results[0].content).toContain(keyword);
    });
  });
});

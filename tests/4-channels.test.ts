import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, authGet, authPost, authPatch, authDelete, app } from "./helpers.js";

describe("Channels", () => {
  beforeAll(async () => {
    await app.ready();
  });

  // Helper: create a community with an owner and optionally an admin and a member
  async function setupCommunity() {
    const owner = await createTestUser();
    const commRes = await authPost("/api/communities", owner.cookie, { name: `comm-${owner.name}` });
    const community = JSON.parse(commRes.body);
    return { owner, community };
  }

  async function setupCommunityWithMembers() {
    const { owner, community } = await setupCommunity();

    const admin = await createTestUser();
    await authPost(`/api/communities/${community.id}/join`, admin.cookie);
    await authPatch(`/api/communities/${community.id}/members/${admin.userId}`, owner.cookie, {
      role: "admin",
    });

    const member = await createTestUser();
    await authPost(`/api/communities/${community.id}/join`, member.cookie);

    return { owner, admin, member, community };
  }

  describe("Create Channel", () => {
    it("should create a public channel as admin and return 201", async () => {
      const { owner, community } = await setupCommunity();

      const res = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "general",
        isPrivate: false,
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.name).toBe("general");
      expect(body.isPrivate).toBe(false);
      expect(body.communityId).toBe(community.id);
    });

    it("should create a private channel as admin and return 201", async () => {
      const { owner, community } = await setupCommunity();

      const res = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "secret-channel",
        isPrivate: true,
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.name).toBe("secret-channel");
      expect(body.isPrivate).toBe(true);
    });

    it("should return 403 when non-admin tries to create a channel", async () => {
      const { member, community } = await setupCommunityWithMembers();

      const res = await authPost(`/api/communities/${community.id}/channels`, member.cookie, {
        name: "unauthorized-channel",
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe("List Channels", () => {
    it("should list all channels (public + private) for community member", async () => {
      const { owner, community } = await setupCommunity();

      await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "public-chan",
        isPrivate: false,
      });
      await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "private-chan",
        isPrivate: true,
      });

      const res = await authGet(`/api/communities/${community.id}/channels`, owner.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThanOrEqual(2);
      const names = body.map((c: any) => c.name);
      expect(names).toContain("public-chan");
      expect(names).toContain("private-chan");
    });
  });

  describe("Join Channel", () => {
    it("should join a public channel as a community member", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "joinable",
        isPrivate: false,
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authPost(`/api/channels/${channel.id}/join`, member.cookie);
      expect(res.statusCode).toBe(201);
    });

    it("should return 403 when non-admin tries to self-join a private channel", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "private-no-join",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authPost(`/api/channels/${channel.id}/join`, member.cookie);
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Add Member to Private Channel", () => {
    it("should allow admin to add a member to a private channel with 201", async () => {
      const { owner, admin, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "private-addable",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authPost(`/api/channels/${channel.id}/members`, admin.cookie, {
        userId: member.userId,
      });
      expect(res.statusCode).toBe(201);
    });

    it("should return 403 when non-admin tries to add a member to channel", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();
      const anotherMember = await createTestUser();
      await authPost(`/api/communities/${community.id}/join`, anotherMember.cookie);

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "private-noadd",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      // Member (non-admin) tries to add anotherMember
      const res = await authPost(`/api/channels/${channel.id}/members`, member.cookie, {
        userId: anotherMember.userId,
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Read Channel Messages", () => {
    it("should allow community member to read public channel messages", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "readable-public",
        isPrivate: false,
      });
      const channel = JSON.parse(chanRes.body);

      // Send a message as owner
      await authPost(`/api/channels/${channel.id}/messages`, owner.cookie, {
        content: "Hello from owner",
      });

      // Member reads messages
      const res = await authGet(`/api/channels/${channel.id}/messages`, member.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
    });

    it("should return 403 for non-member reading private channel messages", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "secret-msgs",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      // Member (not added to private channel) tries to read
      const res = await authGet(`/api/channels/${channel.id}/messages`, member.cookie);
      expect(res.statusCode).toBe(403);
    });

    it("should allow user with granted private access to see full history", async () => {
      const { owner, admin, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "history-chan",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      // Send a message before member is added
      await authPost(`/api/channels/${channel.id}/messages`, owner.cookie, {
        content: "Pre-access message",
      });

      // Add member to private channel
      await authPost(`/api/channels/${channel.id}/members`, admin.cookie, {
        userId: member.userId,
      });

      // Member should now see the full history including the pre-access message
      const res = await authGet(`/api/channels/${channel.id}/messages`, member.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThanOrEqual(1);
      const contents = body.map((m: any) => m.content);
      expect(contents).toContain("Pre-access message");
    });
  });

  describe("Update Channel", () => {
    it("should update channel name as admin", async () => {
      const { owner, community } = await setupCommunity();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "old-name",
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authPatch(`/api/channels/${channel.id}`, owner.cookie, {
        name: "new-name",
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("new-name");
    });

    it("should toggle channel to private and auto-add owner", async () => {
      const { owner, community } = await setupCommunity();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "toggle-private",
        isPrivate: false,
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authPatch(`/api/channels/${channel.id}`, owner.cookie, {
        isPrivate: true,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.isPrivate).toBe(true);

      // Owner should still be able to read messages (auto-added)
      const msgRes = await authGet(`/api/channels/${channel.id}/messages`, owner.cookie);
      expect(msgRes.statusCode).toBe(200);
    });
  });

  describe("Delete Channel", () => {
    it("should allow admin to delete a channel", async () => {
      const { owner, community } = await setupCommunity();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "delete-me",
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authDelete(`/api/channels/${channel.id}`, owner.cookie);
      expect(res.statusCode).toBe(200);

      // Channel should be gone
      const getRes = await authGet(`/api/channels/${channel.id}/messages`, owner.cookie);
      // Should fail because channel no longer exists
      expect(getRes.statusCode).toBeGreaterThanOrEqual(400);
    });

    it("should return 403 when non-admin tries to delete a channel", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "nodelete",
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authDelete(`/api/channels/${channel.id}`, member.cookie);
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Channel Members", () => {
    it("should return members list with { members, total }", async () => {
      const { owner, member, community } = await setupCommunityWithMembers();

      const chanRes = await authPost(`/api/communities/${community.id}/channels`, owner.cookie, {
        name: "members-list",
        isPrivate: false,
      });
      const channel = JSON.parse(chanRes.body);

      const res = await authGet(`/api/channels/${channel.id}/members`, owner.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.members).toBeDefined();
      expect(Array.isArray(body.members)).toBe(true);
      expect(body.total).toBeDefined();
      expect(typeof body.total).toBe("number");
      // For a public channel, total should include all community members
      expect(body.total).toBeGreaterThanOrEqual(2);
    });
  });

  describe("Private Channel Owner Auto-Add", () => {
    it("should auto-add community owner when admin creates a private channel", async () => {
      const { owner, admin, community } = await setupCommunityWithMembers();

      // Admin creates a private channel
      const chanRes = await authPost(`/api/communities/${community.id}/channels`, admin.cookie, {
        name: "admin-private",
        isPrivate: true,
      });
      const channel = JSON.parse(chanRes.body);

      // Owner should have access to the private channel
      const msgRes = await authGet(`/api/channels/${channel.id}/messages`, owner.cookie);
      expect(msgRes.statusCode).toBe(200);
    });
  });
});

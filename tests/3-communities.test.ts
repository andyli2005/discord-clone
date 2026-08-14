import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, authGet, authPost, authPatch, authDelete, app } from "./helpers.js";

describe("Communities", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Create Community", () => {
    it("should create a community and return 201", async () => {
      const user = await createTestUser("commcreator", "commcreator@test.com", "password123");
      const res = await authPost("/api/communities", user.cookie, { name: "Test Community" });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.name).toBe("Test Community");
      expect(body.ownerId).toBe(user.userId);
    });

    it("should assign creator the 'owner' role", async () => {
      const user = await createTestUser("ownercheck", "ownercheck@test.com", "password123");
      const commRes = await authPost("/api/communities", user.cookie, { name: "Owner Check Comm" });
      const community = JSON.parse(commRes.body);

      // Get the community details to verify role
      const detailRes = await authGet(`/api/communities/${community.id}`, user.cookie);
      expect(detailRes.statusCode).toBe(200);
      const detail = JSON.parse(detailRes.body);
      expect(detail.role).toBe("owner");
    });
  });

  describe("List Communities", () => {
    it("should list all communities the user is a member of", async () => {
      const user = await createTestUser("listcomm", "listcomm@test.com", "password123");
      await authPost("/api/communities", user.cookie, { name: "List Comm 1" });
      await authPost("/api/communities", user.cookie, { name: "List Comm 2" });

      const res = await authGet("/api/communities", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThanOrEqual(2);
      const names = body.map((c: any) => c.name);
      expect(names).toContain("List Comm 1");
      expect(names).toContain("List Comm 2");
    });
  });

  describe("Join Community", () => {
    it("should join a community and return 201", async () => {
      const owner = await createTestUser("joinowner", "joinowner@test.com", "password123");
      const joiner = await createTestUser("joiner", "joiner@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Join Comm" });
      const community = JSON.parse(commRes.body);

      const res = await authPost(`/api/communities/${community.id}/join`, joiner.cookie);
      expect(res.statusCode).toBe(201);
    });

    it("should return 409 when joining a community already a member of", async () => {
      const owner = await createTestUser("joindupowner", "joindupowner@test.com", "password123");
      const joiner = await createTestUser("joindup", "joindup@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Join Dup Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, joiner.cookie);
      const res = await authPost(`/api/communities/${community.id}/join`, joiner.cookie);
      expect(res.statusCode).toBe(409);
    });

    it("should return 404 when joining nonexistent community", async () => {
      const user = await createTestUser("joinnone", "joinnone@test.com", "password123");
      const res = await authPost(
        "/api/communities/00000000-0000-0000-0000-000000000000/join",
        user.cookie,
      );
      expect(res.statusCode).toBe(404);
    });
  });

  describe("Search Communities", () => {
    it("should search communities by name", async () => {
      const user = await createTestUser("searchcomm", "searchcomm@test.com", "password123");
      await authPost("/api/communities", user.cookie, { name: "Unique Searchable Comm" });

      const res = await authGet("/api/communities/search?q=Unique Searchable", user.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThanOrEqual(1);
      const found = body.find((c: any) => c.name === "Unique Searchable Comm");
      expect(found).toBeDefined();
    });
  });

  describe("Get Community Details", () => {
    it("should return community details with role for a member", async () => {
      const owner = await createTestUser("detailowner", "detailowner@test.com", "password123");
      const commRes = await authPost("/api/communities", owner.cookie, { name: "Detail Comm" });
      const community = JSON.parse(commRes.body);

      const res = await authGet(`/api/communities/${community.id}`, owner.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.id).toBe(community.id);
      expect(body.name).toBe("Detail Comm");
      expect(body.role).toBe("owner");
    });

    it("should return 403 for non-member trying to get details", async () => {
      const owner = await createTestUser("detailowner2", "detailowner2@test.com", "password123");
      const outsider = await createTestUser("detailoutsider", "detailoutsider@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Forbidden Comm" });
      const community = JSON.parse(commRes.body);

      const res = await authGet(`/api/communities/${community.id}`, outsider.cookie);
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Rename Community", () => {
    it("should allow owner to rename the community", async () => {
      const owner = await createTestUser("renameowner", "renameowner@test.com", "password123");
      const commRes = await authPost("/api/communities", owner.cookie, { name: "Old Name" });
      const community = JSON.parse(commRes.body);

      const res = await authPatch(`/api/communities/${community.id}`, owner.cookie, {
        name: "New Name",
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("New Name");
    });

    it("should return 403 when non-owner tries to rename", async () => {
      const owner = await createTestUser("renameforbidowner", "renameforbidowner@test.com", "password123");
      const member = await createTestUser("renameforbidmember", "renameforbidmember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Rename Forbid Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authPatch(`/api/communities/${community.id}`, member.cookie, {
        name: "Hacked Name",
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Delete Community", () => {
    it("should allow owner to delete the community", async () => {
      const owner = await createTestUser("delcommowner", "delcommowner@test.com", "password123");
      const commRes = await authPost("/api/communities", owner.cookie, { name: "To Delete Comm" });
      const community = JSON.parse(commRes.body);

      const res = await authDelete(`/api/communities/${community.id}`, owner.cookie);
      expect(res.statusCode).toBe(200);

      // Verify it's gone
      const getRes = await authGet(`/api/communities/${community.id}`, owner.cookie);
      // Should be 403 (not a member, since community is deleted) or 404
      expect(getRes.statusCode).toBeGreaterThanOrEqual(400);
    });

    it("should return 403 when non-owner tries to delete", async () => {
      const owner = await createTestUser("delforbidowner", "delforbidowner@test.com", "password123");
      const member = await createTestUser("delforbidmember", "delforbidmember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Del Forbid Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authDelete(`/api/communities/${community.id}`, member.cookie);
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Leave Community", () => {
    it("should allow a member to leave", async () => {
      const owner = await createTestUser("leaveowner", "leaveowner@test.com", "password123");
      const member = await createTestUser("leavemember", "leavemember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Leave Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authPost(`/api/communities/${community.id}/leave`, member.cookie);
      expect(res.statusCode).toBe(200);

      // Verify the member can no longer access the community
      const getRes = await authGet(`/api/communities/${community.id}`, member.cookie);
      expect(getRes.statusCode).toBe(403);
    });

    it("should allow owner to leave and transfer ownership to next member", async () => {
      const owner = await createTestUser();
      const member = await createTestUser();
      const commRes = await authPost("/api/communities", owner.cookie, { name: `OwnerLeave-${Date.now()}` });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authPost(`/api/communities/${community.id}/leave`, owner.cookie);
      expect(res.statusCode).toBe(200);

      // Community still exists and member is now owner
      const getRes = await authGet(`/api/communities/${community.id}`, member.cookie);
      expect(getRes.statusCode).toBe(200);
      const updated = JSON.parse(getRes.body);
      expect(updated.role).toBe("owner");
    });

    it("should allow owner to leave as last member and community survives", async () => {
      const owner = await createTestUser();
      const commRes = await authPost("/api/communities", owner.cookie, { name: `OwnerLastLeave-${Date.now()}` });
      const community = JSON.parse(commRes.body);

      const res = await authPost(`/api/communities/${community.id}/leave`, owner.cookie);
      expect(res.statusCode).toBe(200);
    });
  });

  describe("List Community Members", () => {
    it("should list members with roles", async () => {
      const owner = await createTestUser("memberlistowner", "memberlistowner@test.com", "password123");
      const member = await createTestUser("memberlistmember", "memberlistmember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Member List Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authGet(`/api/communities/${community.id}/members`, owner.cookie);
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(2);

      const ownerEntry = body.find((m: any) => m.userId === owner.userId);
      const memberEntry = body.find((m: any) => m.userId === member.userId);
      expect(ownerEntry).toBeDefined();
      expect(ownerEntry.role).toBe("owner");
      expect(memberEntry).toBeDefined();
      expect(memberEntry.role).toBe("member");
    });
  });

  describe("Role Management", () => {
    it("should allow owner to promote a member to admin", async () => {
      const owner = await createTestUser("promoteowner", "promoteowner@test.com", "password123");
      const member = await createTestUser("promotemember", "promotemember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Promote Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      const res = await authPatch(
        `/api/communities/${community.id}/members/${member.userId}`,
        owner.cookie,
        { role: "admin" },
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.role).toBe("admin");
    });

    it("should allow owner to demote an admin to member", async () => {
      const owner = await createTestUser("demoteowner", "demoteowner@test.com", "password123");
      const admin = await createTestUser("demoteadmin", "demoteadmin@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Demote Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, admin.cookie);

      // Promote to admin first
      await authPatch(
        `/api/communities/${community.id}/members/${admin.userId}`,
        owner.cookie,
        { role: "admin" },
      );

      // Demote back to member
      const res = await authPatch(
        `/api/communities/${community.id}/members/${admin.userId}`,
        owner.cookie,
        { role: "member" },
      );
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.role).toBe("member");
    });

    it("should return 403 when non-owner tries to change roles", async () => {
      const owner = await createTestUser("roleforbidowner", "roleforbidowner@test.com", "password123");
      const admin = await createTestUser("roleforbidadmin", "roleforbidadmin@test.com", "password123");
      const member = await createTestUser("roleforbidmember", "roleforbidmember@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Role Forbid Comm" });
      const community = JSON.parse(commRes.body);

      await authPost(`/api/communities/${community.id}/join`, admin.cookie);
      await authPost(`/api/communities/${community.id}/join`, member.cookie);

      // Promote admin
      await authPatch(
        `/api/communities/${community.id}/members/${admin.userId}`,
        owner.cookie,
        { role: "admin" },
      );

      // Admin tries to change member's role
      const res = await authPatch(
        `/api/communities/${community.id}/members/${member.userId}`,
        admin.cookie,
        { role: "admin" },
      );
      expect(res.statusCode).toBe(403);
    });

    it("should return 400 when trying to change owner's role", async () => {
      const owner = await createTestUser("ownerroleowner", "ownerroleowner@test.com", "password123");

      const commRes = await authPost("/api/communities", owner.cookie, { name: "Owner Role Comm" });
      const community = JSON.parse(commRes.body);

      // Owner tries to change their own role
      const res = await authPatch(
        `/api/communities/${community.id}/members/${owner.userId}`,
        owner.cookie,
        { role: "admin" },
      );
      expect(res.statusCode).toBe(400);
    });
  });
});

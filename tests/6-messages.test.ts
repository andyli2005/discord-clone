import { describe, it, expect, beforeAll } from "vitest";
import { createTestUser, authGet, authPost, authPatch, authDelete, app } from "./helpers.js";

const boundary = "----testboundary";
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64"
);

function buildMultipart(
  fields: { name: string; value: string }[],
  files: { name: string; filename: string; type: string; data: Buffer }[]
) {
  const parts: Buffer[] = [];
  for (const f of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`
      )
    );
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`
      )
    );
    parts.push(f.data);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

/** Helper: create a community + public channel accessible by a user */
async function createCommunityAndChannel(ownerCookie: string) {
  const comRes = await authPost("/api/communities", ownerCookie, {
    name: `MsgTestCom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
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

describe("Messages", () => {
  beforeAll(async () => {
    await app.ready();
  });

  describe("Send message to channel", () => {
    it("should send a message to a channel and return 201 with expected fields", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const res = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "Hello channel!" }
      );

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.authorId).toBe(user1.userId);
      expect(body.content).toBe("Hello channel!");
      expect(body.createdAt).toBeDefined();
    });
  });

  describe("Send message to conversation", () => {
    it("should send a message to a conversation and return 201", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      const res = await authPost(
        `/api/conversations/${conv.id}/messages`,
        user1.cookie,
        { content: "Hello conversation!" }
      );

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.authorId).toBe(user1.userId);
      expect(body.content).toBe("Hello conversation!");
      expect(body.createdAt).toBeDefined();
    });
  });

  describe("Empty message", () => {
    it("should accept a message with empty content", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const res = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "" }
      );
      expect(res.statusCode).toBe(201);
    });
  });

  describe("Send with attachment", () => {
    it("should send a message with a PNG attachment", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const body = buildMultipart(
        [{ name: "content", value: "With image" }],
        [{ name: "file", filename: "test.png", type: "image/png", data: PNG_1x1 }]
      );

      const res = await app.inject({
        method: "POST",
        url: `/api/channels/${channel.id}/messages`,
        headers: {
          cookie: user1.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(201);
      const parsed = JSON.parse(res.body);
      expect(parsed.attachments).toBeDefined();
      expect(parsed.attachments.length).toBe(1);
      expect(parsed.attachments[0].fileName).toBe("test.png");
      expect(parsed.attachments[0].contentType).toBe("image/png");
      expect(parsed.attachments[0].fileKey).toBeDefined();
    });
  });

  describe("Max 4 attachments", () => {
    it("should reject sending more than 4 attachments", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const files = [];
      for (let i = 0; i < 5; i++) {
        files.push({
          name: "file",
          filename: `test${i}.png`,
          type: "image/png",
          data: PNG_1x1,
        });
      }

      const body = buildMultipart(
        [{ name: "content", value: "Too many files" }],
        files
      );

      const res = await app.inject({
        method: "POST",
        url: `/api/channels/${channel.id}/messages`,
        headers: {
          cookie: user1.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe("Invalid file type", () => {
    it("should return 400 for a non-image file type", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const body = buildMultipart(
        [{ name: "content", value: "With bad file" }],
        [
          {
            name: "file",
            filename: "evil.exe",
            type: "application/octet-stream",
            data: Buffer.from("not an image"),
          },
        ]
      );

      const res = await app.inject({
        method: "POST",
        url: `/api/channels/${channel.id}/messages`,
        headers: {
          cookie: user1.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe("Get channel message history", () => {
    it("should return messages newest first with limit", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      // Send 5 messages with a small delay to ensure unique timestamps
      for (let i = 1; i <= 5; i++) {
        await authPost(`/api/channels/${channel.id}/messages`, user1.cookie, {
          content: `Message ${i}`,
        });
        await new Promise((r) => setTimeout(r, 5));
      }

      const res = await authGet(
        `/api/channels/${channel.id}/messages?limit=3`,
        user1.cookie
      );
      expect(res.statusCode).toBe(200);
      const messages = JSON.parse(res.body);

      expect(messages.length).toBe(3);
      // Newest first
      expect(messages[0].content).toBe("Message 5");
      expect(messages[1].content).toBe("Message 4");
      expect(messages[2].content).toBe("Message 3");
    });
  });

  describe("Pagination with before param", () => {
    it("should paginate messages using the before parameter", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      // Send 5 messages with a small delay to ensure unique timestamps
      const sentIds: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const r = await authPost(
          `/api/channels/${channel.id}/messages`,
          user1.cookie,
          { content: `Paginate ${i}` }
        );
        sentIds.push(JSON.parse(r.body).id);
        await new Promise((r) => setTimeout(r, 5));
      }

      // Get first page (newest 3)
      const page1Res = await authGet(
        `/api/channels/${channel.id}/messages?limit=3`,
        user1.cookie
      );
      const page1 = JSON.parse(page1Res.body);
      expect(page1.length).toBe(3);
      expect(page1[0].content).toBe("Paginate 5");

      // Get second page using `before` = oldest message's createdAt from page1
      const beforeTs = page1[page1.length - 1].createdAt;
      const page2Res = await authGet(
        `/api/channels/${channel.id}/messages?limit=3&before=${encodeURIComponent(beforeTs)}`,
        user1.cookie
      );
      const page2 = JSON.parse(page2Res.body);
      expect(page2.length).toBe(2);
      expect(page2[0].content).toBe("Paginate 2");
      expect(page2[1].content).toBe("Paginate 1");
    });
  });

  describe("Get conversation message history", () => {
    it("should return messages for a conversation", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      await authPost(`/api/conversations/${conv.id}/messages`, user1.cookie, {
        content: "DM message 1",
      });
      await authPost(`/api/conversations/${conv.id}/messages`, user2.cookie, {
        content: "DM message 2",
      });

      const res = await authGet(
        `/api/conversations/${conv.id}/messages`,
        user1.cookie
      );
      expect(res.statusCode).toBe(200);
      const messages = JSON.parse(res.body);
      expect(messages.length).toBe(2);
      // Newest first
      expect(messages[0].content).toBe("DM message 2");
      expect(messages[1].content).toBe("DM message 1");
    });
  });

  describe("Can't read messages without access", () => {
    it("should return 403 for non-member reading channel messages", async () => {
      const user1 = await createTestUser();
      const outsider = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const res = await authGet(
        `/api/channels/${channel.id}/messages`,
        outsider.cookie
      );
      expect(res.statusCode).toBe(403);
    });

    it("should return 403 for non-participant reading conversation messages", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const outsider = await createTestUser();

      const convRes = await authPost("/api/conversations", user1.cookie, {
        participantIds: [user2.userId],
      });
      const conv = JSON.parse(convRes.body);

      const res = await authGet(
        `/api/conversations/${conv.id}/messages`,
        outsider.cookie
      );
      expect(res.statusCode).toBe(403);
    });
  });

  describe("Edit own message", () => {
    it("should update content and set updatedAt", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const sendRes = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "Original" }
      );
      const msg = JSON.parse(sendRes.body);

      const editRes = await authPatch(`/api/messages/${msg.id}`, user1.cookie, {
        content: "Edited",
      });
      expect(editRes.statusCode).toBe(200);
      const edited = JSON.parse(editRes.body);
      expect(edited.content).toBe("Edited");
      expect(edited.updatedAt).toBeDefined();
      // updatedAt should be different from (or at least >= ) the original createdAt
      expect(new Date(edited.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(msg.createdAt).getTime()
      );
    });
  });

  describe("Can't edit other's message", () => {
    it("should return 403 when editing another user's message", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      // user2 joins community so they can access the channel
      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      const sendRes = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "User1 message" }
      );
      const msg = JSON.parse(sendRes.body);

      const editRes = await authPatch(`/api/messages/${msg.id}`, user2.cookie, {
        content: "Hacked!",
      });
      expect(editRes.statusCode).toBe(403);
    });
  });

  describe("Delete own message", () => {
    it("should delete the message and it should be gone from history", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const sendRes = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "To be deleted" }
      );
      const msg = JSON.parse(sendRes.body);

      const deleteRes = await authDelete(`/api/messages/${msg.id}`, user1.cookie);
      expect(deleteRes.statusCode).toBe(200);

      // Verify message is gone
      const historyRes = await authGet(
        `/api/channels/${channel.id}/messages`,
        user1.cookie
      );
      const messages = JSON.parse(historyRes.body);
      const found = messages.find((m: any) => m.id === msg.id);
      expect(found).toBeUndefined();
    });
  });

  describe("Can't delete other's message", () => {
    it("should return 403 when deleting another user's message", async () => {
      const user1 = await createTestUser();
      const user2 = await createTestUser();
      const { community, channel } = await createCommunityAndChannel(user1.cookie);

      await authPost(`/api/communities/${community.id}/join`, user2.cookie);

      const sendRes = await authPost(
        `/api/channels/${channel.id}/messages`,
        user1.cookie,
        { content: "My message" }
      );
      const msg = JSON.parse(sendRes.body);

      const deleteRes = await authDelete(`/api/messages/${msg.id}`, user2.cookie);
      expect(deleteRes.statusCode).toBe(403);
    });
  });

  describe("Serve uploaded file", () => {
    it("should serve an uploaded attachment via GET /api/uploads/*", async () => {
      const user1 = await createTestUser();
      const { channel } = await createCommunityAndChannel(user1.cookie);

      const body = buildMultipart(
        [{ name: "content", value: "Image message" }],
        [{ name: "file", filename: "serve.png", type: "image/png", data: PNG_1x1 }]
      );

      const sendRes = await app.inject({
        method: "POST",
        url: `/api/channels/${channel.id}/messages`,
        headers: {
          cookie: user1.cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });

      const msg = JSON.parse(sendRes.body);
      const fileKey = msg.attachments[0].fileKey;

      const fileRes = await authGet(`/api/uploads/${fileKey}`, user1.cookie);
      expect(fileRes.statusCode).toBe(200);
      expect(fileRes.headers["content-type"]).toBe("image/png");
      // The body should be the PNG bytes
      expect(fileRes.rawPayload.length).toBe(PNG_1x1.length);
    });
  });

  describe("Path traversal blocked", () => {
    it("should return 400 for path traversal attempts", async () => {
      const user1 = await createTestUser();

      const res = await authGet(
        "/api/uploads/../../etc/passwd",
        user1.cookie
      );
      // Path traversal blocked — either 400 (our check) or 404 (URL normalization)
      expect([400, 404]).toContain(res.statusCode);
    });
  });
});

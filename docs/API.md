# API Reference

Base URL: `https://jada.cse356.compas.cs.stonybrook.edu`

All protected endpoints require a valid session cookie (`better-auth.session_token`) obtained via sign-in or sign-up. Authenticated requests that lack a valid session return `401 { "error": "Unauthorized" }`.

Rate limits are enforced at the Nginx layer per client IP and vary by route family:
- Auth routes (`/api/auth/*`): 2000 req/s
- Read routes (search, listings, default): 10000 req/s
- Write routes (messages, communities, channels, conversations, profile): 5000 req/s
- Sign-up (external IPs): 20 req/s
- Avatar/attachment upload (external IPs): 5 req/s

Exceeding returns `429`.

---

## Authentication

Authentication endpoints under `/api/auth/*` do **not** require an existing session (except account-linking routes noted below). They are handled by better-auth and have their own internal rate limit of 1000 requests per 10-second window.

### Sign Up
```
POST /api/auth/sign-up/email
```
Body: `{ "email": string, "password": string, "name": string, "username": string }`

Responses:
- `200` — `{ "user": { "id", "email", "name", "username", ... }, "session": { "id", "token", "expiresAt", ... } }` — sets session cookie
- `422` — validation error (missing fields, username format invalid, etc.)

Username must be 1–32 chars, pattern `[a-zA-Z0-9_.\-]+`. Minimum password length: 1.

---

### Sign In (Email)
```
POST /api/auth/sign-in/email
```
Body: `{ "email": string, "password": string }`

Responses:
- `200` — `{ "user": { ... }, "session": { ... } }` — sets session cookie
- `401` — invalid credentials

---

### Sign In (Username)
```
POST /api/auth/sign-in/username
```
Body: `{ "username": string, "password": string }`

Responses:
- `200` — `{ "user": { ... }, "session": { ... } }` — sets session cookie
- `401` — invalid credentials

---

### Sign Out
```
POST /api/auth/sign-out
```
Auth required: Yes

Responses:
- `200` — `{ "success": true }` — session cleared, cookie removed

---

### Get Session
```
GET /api/auth/get-session
```
Auth required: Yes

Responses:
- `200` — `{ "session": { "id", "userId", "expiresAt", ... }, "user": { "id", "email", "name", "username", ... } }`
- `401` — no valid session

---

### OAuth / OIDC Sign In
```
GET /api/auth/sign-in/social?provider=course-oidc
GET /api/auth/sign-in/social?provider=github
GET /api/auth/sign-in/social?provider=google
```
Redirects to the provider's authorization page. After auth, redirects back to the app and sets session cookie.

OAuth callback endpoints (handled automatically):
```
GET /api/auth/callback/course-oidc
GET /api/auth/callback/github
GET /api/auth/callback/google
```

---

### Update User
```
POST /api/auth/update-user
```
Auth required: Yes
Body: `{ "name": string }`

Responses:
- `200` — updated user object
- `409` — `{ "error": "Username is already taken" }`

---

### Change Password
```
POST /api/auth/change-password
```
Auth required: Yes
Body: `{ "currentPassword": string, "newPassword": string }`

---

### List Sessions
```
GET /api/auth/list-sessions
```
Auth required: Yes

Response: `200` — array of active sessions for the current user

---

### Account Linking

These endpoints require authentication (session cookie).

```
GET  /api/auth/is-new-oauth-user
```
Response: `200 { "isNew": boolean }`

Returns `true` if the current user was created via OAuth within the last 120 seconds and has no local password set. Used to prompt new OAuth users to link to an existing account.

---

```
POST /api/auth/merge-account
```
Body: `{ "username": string, "password": string }`

Merges the current OAuth account into an existing local account. The current user is deleted and the client is signed in as the existing user.

Responses:
- `200` — `{ "success": true }` (with set-cookie headers for the existing user's session)
- `400` — `{ "error": "username and password are required" }` or `{ "error": "Already the same account" }`
- `401` — `{ "error": "Invalid username or password" }`

---

```
GET  /api/auth/linked-accounts
```
Response: `200 { "providers": string[] }`

---

```
POST /api/auth/set-password
```
Body: `{ "newPassword": string }`

Sets a password for the current user (e.g., an OAuth-only user adding local login).

Responses:
- `200` — `{ "success": true }`
- `400` — `{ "error": "Password must be at least 6 characters" }`

---

## Communities

### Create Community
```
POST /api/communities
```
Auth required: Yes
Body: `{ "name": string }`

Responses:
- `201` — `{ "id", "name", "ownerId", "createdAt" }`
- `400` — `{ "error": "Community name is required" }`
- `403` — `{ "error": "You can create at most 100 communities" }`
- `409` — `{ "error": "A community with this name already exists" }` (case-insensitive, globally unique)

> **On `409`:** Community names are unique across all users. If you receive a `409`, the community already exists — look it up with `GET /api/communities` (find it by name, then check `role === null` to confirm you haven't joined yet) or join it with `POST /api/communities/:id/join`. Do **not** append a suffix and create a new community; doing so will give you a different set of channel IDs than the original community.

---

### List All Communities
```
GET /api/communities
```
Auth required: Yes

Response: `200` — array of `{ "id", "name", "ownerId", "createdAt", "role" }` (all communities; `role` is `null` for communities the user has not joined)

> **Note:** To check membership, test `role !== null`. The UI sidebar filters on this to show only joined communities.

---

### Search Communities by Name
```
GET /api/communities/search?q=<query>
```
Auth required: Yes

Responses:
- `200` — array of `{ "id", "name", "ownerName", "ownerUsername", "joined": boolean }` (max 20 results, substring match)
- `400` — `{ "error": "Search query is required" }` if `q` is missing or empty

---

### Get Community
```
GET /api/communities/:id
```
Auth required: Yes (must be a member)

Responses:
- `200` — community object + `"role"` field
- `403` — not a member (also returned if community does not exist and user is not a member)

---

### Rename Community
```
PATCH /api/communities/:id
```
Auth required: Yes (owner only)
Body: `{ "name": string }`

Responses: `200` (updated community object) | `403` | `404` | `409`

Side effect: emits `community:update` WebSocket event.

---

### Delete Community
```
DELETE /api/communities/:id
```
Auth required: Yes (owner only)

Responses: `200 { "message": "Community deleted" }` | `403` | `404`

Side effect: emits `community:delete` WebSocket event.

---

### Join Community
```
POST /api/communities/:id/join
```
Auth required: Yes

Responses:
- `201 { "message": "Joined community" }`
- `404` — community not found
- `409` — already a member

Side effect: emits `membership:update` WebSocket event.

---

### Leave Community
```
POST /api/communities/:id/leave
```
Auth required: Yes (must be a member)

Response: `200 { "message": "Left community" }` | `403`

If the owner leaves, the next most senior member (admin first, then earliest joined) is promoted to owner.

Side effect: emits `membership:update` WebSocket event.

---

### List Community Members
```
GET /api/communities/:id/members
```
Auth required: Yes (must be a member)

Response: `200` — array of `{ "userId", "name", "username", "role" }` sorted by role (owner > admin > member)

---

### Update Member Role
```
PATCH /api/communities/:id/members/:userId
```
Auth required: Yes (owner only)
Body: `{ "role": "admin" | "member" }`

Responses:
- `200 { "userId", "role" }`
- `400` — invalid role or trying to change own role
- `403` — not the owner
- `404` — user not a member

---

## Channels

Channels belong to communities. **Public channels** are accessible to all community members without an explicit join. **Private channels** require an admin to explicitly add members.

### Create Channel
```
POST /api/communities/:communityId/channels
```
Auth required: Yes (admin or owner)
Body: `{ "name": string, "isPrivate"?: boolean }`

`isPrivate` defaults to `false`.

Responses:
- `201` — `{ "id", "communityId", "name", "isPrivate", "createdAt" }`
- `400` — name required
- `403` — not admin/owner
- `409` — name already exists in community (case-sensitive)

Side effect: emits `channel:create` WebSocket event.

---

### List Channels
```
GET /api/communities/:communityId/channels
```
Auth required: Yes (must be community member)

Response: `200` — array of channel objects `{ "id", "communityId", "name", "isPrivate", "createdAt" }` (all channels, including private ones)

---

### Join Channel
```
POST /api/channels/:channelId/join
```
Auth required: Yes (community member; admin/owner required for private channels)

Responses:
- `201 { "message": "Joined channel" }`
- `200 { "message": "Already a member" }` (idempotent)
- `403` — not community member, or private channel requires admin grant
- `404` — channel not found

---

### Update Channel
```
PATCH /api/channels/:channelId
```
Auth required: Yes (admin or owner)
Body: `{ "name"?: string, "isPrivate"?: boolean }`

Responses: `200` (updated channel object) | `403` | `404` | `409`

Side effect: emits `channel:update` WebSocket event.

---

### Delete Channel
```
DELETE /api/channels/:channelId
```
Auth required: Yes (admin or owner)

Responses: `200 { "message": "Channel deleted" }` | `403` | `404`

Side effect: emits `channel:delete` WebSocket event.

---

### Add Member to Channel
```
POST /api/channels/:channelId/members
```
Auth required: Yes (admin or owner)
Body: `{ "userId": string }`

Responses:
- `201 { "message": "Member added to channel" }`
- `400` — `userId` missing, or target user is not a community member
- `403` — not admin/owner
- `404` — channel not found
- `409` — user already a member

Side effect: emits `membership:update` WebSocket event.

---

### List Channel Members
```
GET /api/channels/:channelId/members?limit=50&offset=0
```
Auth required: Yes (community member)

Query params:
- `limit` — default 50, max 200
- `offset` — default 0

Response: `200 { "members": [{ "userId", "name", "username", "avatarUrl", "presence" }], "total": number }`

For public channels, returns all community members. For private channels, returns only explicit members. Sorted by presence (online > idle > away > offline), then by username.

---

## Conversations

Direct (1-on-1) and group conversations between users.

> **Channel IDs and Conversation IDs are separate namespaces.** A UUID that identifies a channel cannot be used as a conversation ID, and vice versa. To post a message to a channel, use `POST /api/channels/:channelId/messages`. To post to a conversation, use `POST /api/conversations/:conversationId/messages` with an ID obtained from `POST /api/conversations` or `GET /api/conversations`. The exception is `POST /api/read/:id`, which accepts either type.

### Create or Get Conversation
```
POST /api/conversations
```
Auth required: Yes
Body: `{ "participantIds": string[], "isGroup"?: boolean }`

The requesting user is always included. For non-group (1-on-1), returns existing conversation if one exists between the two users.

Responses:
- `201` — new conversation: `{ "id", "name": null, "isGroup", "createdAt", "existing": false }`
- `200` — existing 1-on-1: `{ "id", "isGroup": false, "existing": true }`
- `400` — invalid or empty `participantIds`, fewer than 2 unique participants, or participant not found

---

### List My Conversations
```
GET /api/conversations
```
Auth required: Yes

Response: `200` — array of conversation objects `{ "id", "name", "isGroup", "createdAt", "participants": [{ "conversationId", "userId", "joinedAt" }] }`, sorted by most recent message (or creation time if no messages)

---

### Get Conversation
```
GET /api/conversations/:id
```
Auth required: Yes (participant only)

Response: `200` — conversation + `"participants": [{ "userId", "joinedAt" }]` | `403` | `404`

---

### Rename Group Conversation
```
PATCH /api/conversations/:id
```
Auth required: Yes (participant only, group only)
Body: `{ "name": string }`

Responses: `200` (updated conversation object) | `400` (not a group) | `403` | `404`

Side effect: emits `conversation:update` WebSocket event.

---

### Invite to Group Conversation
```
POST /api/conversations/:id/invite
```
Auth required: Yes (participant only, group only)
Body: `{ "userId": string }`

Responses: `201 { "message": "User invited to conversation" }` | `400` | `403` | `404` | `409`

Side effect: emits `conversation:update` WebSocket event.

---

### List Conversation Members
```
GET /api/conversations/:id/members
```
Auth required: Yes (participant only)

Response: `200` — array of `{ "userId", "name", "username", "avatarUrl", "presence" }` sorted by presence (online > idle > away > offline) | `403` | `404`

---

### Leave Group Conversation
```
POST /api/conversations/:id/leave
```
Auth required: Yes (participant only, group only)

Responses:
- `200 { "message": "Left conversation" }`
- `400` — `{ "error": "Cannot leave a direct conversation" }`
- `403` | `404`

If the last participant leaves, the conversation and all its messages/attachments are permanently deleted.

Side effect: emits `conversation:update` WebSocket event (if other participants remain).

---

## Messages

### Send Message to Channel
```
POST /api/channels/:channelId/messages
```
Auth required: Yes (must have channel access)

Request — JSON:
```json
{ "content": "string (max 8000 chars)" }
```
Request — multipart/form-data:
- `content` field (text)
- Up to 4 image files (jpeg, png, gif, webp; max 2MB each)

At least one of `content` or attachments must be provided.

Responses:
- `201` — message object: `{ "id", "authorId", "channelId", "conversationId", "content", "createdAt", "updatedAt", "attachments": [{ "id", "messageId", "fileKey", "fileName", "contentType", "fileSize", "createdAt" }] }`
- `400` — no content/attachments, content too long, too many attachments, or invalid file type
- `403` — no channel access
- `404` — channel not found

Side effect: emits `message:create` WebSocket event with full message object including attachments.

---

### Send Message to Conversation
```
POST /api/conversations/:conversationId/messages
```
Auth required: Yes (must be a participant)

Same request/response format as channel messages. `403` means not a participant.

Side effect: emits `message:create` WebSocket event.

---

### Get Channel Message History
```
GET /api/channels/:channelId/messages?limit=50&before=<ISO date>
```
Auth required: Yes (channel access)

Query params:
- `limit` — default 50, max 100
- `before` — ISO date string for cursor-based pagination (exclusive: strictly less than)

Response: `200` — array of message objects with `"attachments"`, ordered by `createdAt` desc | `403` | `404`

---

### Get Conversation Message History
```
GET /api/conversations/:conversationId/messages?limit=50&before=<ISO date>
```
Auth required: Yes (participant)

Same format as channel messages.

---

### Edit Message
```
PATCH /api/messages/:messageId
```
Auth required: Yes (author only)
Body: `{ "content": string }`

Responses:
- `200` — updated message object (does **not** include `attachments`)
- `400` — content missing or too long
- `403` — not the author
- `404` — message not found

Side effect: emits `message:update` WebSocket event (message object without attachments).

---

### Delete Message
```
DELETE /api/messages/:messageId
```
Auth required: Yes (author only)

Responses: `200 { "message": "Message deleted" }` | `403` | `404`

Side effect: emits `message:delete` WebSocket event with `{ "id", "channelId", "conversationId" }`. Attachment files are deleted from disk.

---

### Get Attachment
```
GET /api/uploads/<fileKey>
```
Auth required: No (served directly by Nginx from disk, bypassing the application)

Response: `200` — binary file with appropriate `Content-Type`

Cache headers:
- Avatars (`/api/uploads/avatars/*`): `Cache-Control: public, immutable`, expires 7 days
- Other attachments (`/api/uploads/*`): `Cache-Control: public`, expires 1 day

Returns `404` if file not found.

---

## Search

### Search Messages
```
GET  /api/search
POST /api/search
```
Auth required: Yes

A unified endpoint for searching messages across communities and conversations. Accepts parameters via query string (GET) or JSON body (POST).

Parameters (all optional):
- `q` / `query` — full-text search query
- `communityId` / `community_id` — scope search to a community (searches all accessible channels)
- `conversationId` / `channelId` / `channel_id` — scope search to a conversation
- `authorId` / `author_id` — filter by author user ID
- `after` — ISO date, exclusive lower bound (`createdAt > after`)
- `before` — ISO date, inclusive upper bound (`createdAt <= before`)
- `limit` — default 25, max 100

At least one of `communityId` or `conversationId` must be provided. If neither is given, returns an empty array.

Response: `200` — array of `{ "id", "authorId", "channelId", "conversationId", "content", "createdAt", "updatedAt" }`, ordered by `createdAt` desc.

**Community-scoped search:** Only includes messages from channels the user has access to (public channels in communities the user has joined + private channels the user has been added to). If the user is not a community member, returns an empty array.

**Conversation-scoped search:**
- `403` — not a participant
- `404` — conversation not found

> **Note:** Community and conversation scopes are completely separate. A message posted to a conversation will never appear in a community search, and vice versa.

---

### Search Users by Name
```
GET /api/users/search?q=<query>&communityId=<id>
```
Auth required: Yes

- `q` — required, prefix match on username (case-insensitive)
- `communityId` — optional, restrict search to members of this community

Responses:
- `200` — array of up to 200 matching users: `[{ "id", "name", "username", "avatarUrl" }, ...]` (empty array if no match)
- `400` — `{ "error": "Search query is required" }` if `q` is missing or empty

---

## Profiles

### Get My Profile
```
GET /api/profile
```
Auth required: Yes

Response: `200 { "id", "name", "username", "avatarUrl", "isAway", "awayMessage", "presence" }`

`awayMessage` is always present in the response (may be `null`).

---

### Update My Profile
```
PATCH /api/profile
```
Auth required: Yes
Body: `{ "name"?: string, "username"?: string }`

Updates the display name (`name`). Username is immutable after creation — the `username` field is only accepted when the user's current username is `null` (OAuth users setting their username for the first time).

Responses:
- `200` — `{ "id", "name", "username", "avatarUrl", "isAway", "awayMessage", "presence" }`
- `400` — `{ "error": "Nothing to update" }` if both fields are empty
- `409` — username already taken (only when setting initial username)

---

### Upload Avatar
```
POST /api/profile/avatar
```
Auth required: Yes
Request: `multipart/form-data` with single image file (jpeg, png, gif, webp; max 512KB)

Responses:
- `200 { "avatarUrl": "/api/uploads/avatars/<uuid>.<ext>" }`
- `400` — no file or wrong type
- `413` — file too large

---

### Delete Avatar
```
DELETE /api/profile/avatar
```
Auth required: Yes

Response: `200 { "avatarUrl": null }`

---

### Set Presence Status
```
PATCH /api/profile/presence
```
Auth required: Yes
Body: `{ "status": "online" | "idle" | "away", "awayMessage"?: string }`

Sets the user's presence status. For `online`/`idle`, clears the away flag and updates the active connection count. For `away`, sets the away flag (and optionally an away message).

Responses:
- `200 { "presence": "online" | "idle" | "away" }`
- `400` — `{ "error": "status must be online, idle, or away" }`

Side effect: broadcasts `presence:update` WebSocket event if the effective presence status changes.

---

### Set Away Status
```
PATCH /api/profile/away
```
Auth required: Yes
Body: `{ "isAway": boolean, "awayMessage"?: string }`

When `isAway` is set to `false`, `awayMessage` is cleared to `null`.

Responses:
- `200 { "isAway", "awayMessage", "presence" }`
- `400` — `{ "error": "isAway must be a boolean" }`

Side effect: broadcasts `presence:update` WebSocket event if the user's effective presence status changes.

---

### Get Another User's Profile
```
GET /api/users/:userId/profile
```
Auth required: Yes

Response: `200 { "id", "name", "username", "avatarUrl", "isAway", "awayMessage", "presence" }` | `404`

`awayMessage` is always present in the response but is set to `null` when `isAway` is `false`.

---

## Read State

### Mark as Read
```
POST /api/read/:id
```
Auth required: Yes (must have access to the channel or conversation)
Body: `{ "messageId": string }`

Accepts both channel IDs and conversation IDs. The server automatically detects which type the ID belongs to and marks it as read accordingly.

Responses:
- `200 { "success": true }`
- `400` — `{ "error": "messageId is required" }`

Side effect: for conversations, emits `read-receipt:update` WebSocket event to participants.

---

### Get Channel Unread Count
```
GET /api/channels/:channelId/unread
```
Auth required: Yes (channel member)

Response: `200 { "channelId", "unreadCount": number }` | `403`

---

### Get Conversation Read Receipts
```
GET /api/conversations/:conversationId/read-receipts
```
Auth required: Yes (participant)

Response: `200` — array of `{ "userId", "lastReadMessageId", "lastReadAt" }` | `403` | `404`

---

### Get All Unread Counts
```
GET /api/unread
```
Auth required: Yes

Response: `200 { "channels": [{ "channelId", "unreadCount" }], "conversations": [{ "conversationId", "unreadCount" }] }`

Only includes entries with `unreadCount > 0`.

---

## WebSocket

Connection: Socket.IO (WebSocket transport only, no long-polling).

Authentication: The `better-auth.session_token` session cookie must be present on the Socket.IO handshake. Invalid/missing cookies are rejected with `"Unauthorized"`.

Connection limits: max 20 new connections per user per 10 seconds; max 50 concurrent connections per user per worker.

### Client > Server Events

| Event | Payload | Description |
|---|---|---|
| `presence:active` | none | Mark the user as active/online |
| `presence:idle` | none | Mark the user as idle |

Presence events are throttled to 1 per second per socket.

### Server > Client Events

| Event | Payload | Description |
|---|---|---|
| `ready` | none | Fired after the socket joins all rooms on connect |
| `message:create` | message object with `attachments` | New message in a channel or conversation |
| `message:update` | message object (no `attachments`) | Message was edited |
| `message:delete` | `{ "id", "channelId", "conversationId" }` | Message was deleted |
| `presence:update` | `{ "userId", "status", "awayMessage"? }` | User's presence status changed. `status` is one of `"online"`, `"idle"`, `"away"`, `"offline"`. `awayMessage` is only included when `status` is `"away"`. |
| `channel:create` | channel object | New channel created in a community |
| `channel:update` | `{ "channelId", "communityId", "isPrivate", "name" }` | Channel updated |
| `channel:delete` | `{ "channelId", "communityId" }` | Channel deleted |
| `community:update` | `{ "communityId", "name" }` | Community renamed |
| `community:delete` | `{ "communityId" }` | Community deleted |
| `membership:update` | `{ "communityId" }` or `{ "channelId" }` | Member joined/left/role changed |
| `conversation:update` | `{ "conversationId" }` or `{ "conversationId", "name" }` | Conversation updated (member invited/left, or renamed) |
| `read-receipt:update` | `{ "conversationId", "userId", "lastReadMessageId", "lastReadAt" }` | Read position updated |

### Room Structure

On connection, the server joins the socket to:
- `user:<userId>` — personal room
- `community:<communityId>` — for each community the user is a member of
- `channel:<channelId>` — for each accessible channel (all public channels in joined communities + private channels the user was added to)
- `conversation:<conversationId>` — for each conversation the user participates in

---

## Utility

```
GET /ping     -> 200 "pong\n"
GET /health   -> 200 { "status": "ok" }
GET /stats    -> 200 { "websockets": number, "authenticatedUsers": number }
```

These endpoints require no authentication and are not rate limited.

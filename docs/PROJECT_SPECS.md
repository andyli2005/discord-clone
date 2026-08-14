# Messaging System

In this project, you will build a cloud-hosted, real-time text messaging app.

## 1. Authentication and accounts
Before a user can use your app, they must sign in. You must support both local accounts (sign up with a username and password) and OAuth sign-in with Google, GitHub, and the course OAuth2/OpenID Connect provider (realm: `oauth`).

For the course provider, use OpenID Connect discovery at https://infra-auth.cse356.compas.cs.stonybrook.edu/realms/oauth/.well-known/openid-configuration with Client ID `web-service` and Client Secret `web-service-secret`.

When a user signs in with OAuth, give them a choice: create a new account (with an optional password for direct login later), or connect that OAuth login to an existing account by providing that account's credentials. Users may also link additional OAuth providers or set a password from their account settings. "Connecting" means that multiple login methods will lead to the same user account, with the same profile, communities, conversations, and message history.

Users should be able to stay signed in from multiple devices/browsers at once. Treat each login as its own session; signing out of one session should not sign the user out of their other sessions.

## 2. Profile and presence
Each account has a profile: a display name, an avatar, and a presence status.

Presence is based on all of a user's connections together. Use exactly four statuses: `online`, `idle`, `away`, and `offline`.

- A user is `offline` when they have no connections.
- A user is `online` when they have at least one connection and there has been activity, as determined by the web browser, in any connection within the last 1 minute (disconnect/reconnect doesn't count as activity).
- A user is `idle` when they have at least one connection, but there has been no activity in any connection within the last 1 minute.
- A user is `away` when they set themselves to `away`; this should override `online` and `idle`.

While away, users can set an away message that other users can see.

## 3. Communities
Users can create communities and join communities. A community is a named shared space with a membership list and a set of channels. A user may join any number of communities, but may create at most 100.

The UI should show the list of community users. In this list, each user should be shown with their precnse information.

## 4. Channels (within a community)
Each community has channels. Channels are either private or public. Channels are visible to all community members. Only community administrators can create channels or change a channel's private/public option. Channels do not have their own separate "owners" beyond the community owner and administrators.

Channels store messages permanently. Users may only read message history for public channels and private channels which they joined. If a user is granted access to a private channel, they can read the channel's full message history.

## 5. Direct conversations (outside communities)
In addition to communities, users can have direct conversations that are not attached to any community. A direct conversation can be one-to-one or a group direct conversation.

A group direct conversation has an explicit participant list and a single shared message history. Group direct conversation history is retained as long as at least one participant remains in the group. Participants can be invited to a group by any group member. Participants can voluntarily leave a group, but cannot be kicked out. Participants in a group can see the full message history.

If everyone leaves a group direct conversation, the conversation and its history are permanently erased. If later a new group direct conversation is started with the same set of participants, it is a new conversation with an empty history.

## 6. Messages
Messages appear in real time for connected users, and the messages must be stored so users can read them later. Each message should have an author, a timestamp, a unique identifier, Unicode text content, and up to 4 optional image attachments. User can scroll "up" into message history to see old messages. Even when a user is not in a channel, their client receives message notifications for the channels in their commnity and the UI will reflect how many unread messages they have in any given channel.

Users can edit and delete their own messages. When a message is edited, everyone sees the updated content (in real time for connected users). When a message is deleted, it disappears for all connected users and is removed from the stored conversation history.

## 7. Search
The system supports full-text search in the message history. Search requests are scoped: either within a community or within a single direct messaging (one-to-one or group) conversation. When searching within a community, the search results must include the public channels and the private channels which the user has access to (and must not include any private channels where the user has no permission to read). Search results must reflect edits and deletions. If messages are edited, results for search requests made shortly afterwards must be based on the latest (updated) message contents.

Search operations must support filters on author and time range. Return results newest-first, and include the message content, author, timestamp, and enough information to jump to the right place (and load nearby context) in the message history.

## 8. Read state
Track read state on the server. Read state is per-user, per-channel and per-direct-conversation (not per device), so reading a message on one device should count as read for that user everywhere. When a new message arrives in a channel or direct conversation after the user's current read state, mark that channel or direct conversation as unread for that user until they read it.

In direct conversations, show read receipts (participants can see when others have read). In channels, do not show/expose individual read positions; only show whether the user has unread messages.

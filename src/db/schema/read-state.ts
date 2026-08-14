import { pgTable, text, timestamp, uuid, uniqueIndex, index } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { user } from "./auth-schema.ts";
import { channel } from "./channels.ts";
import { conversation } from "./conversations.ts";
import { message } from "./messages.ts";

export const readStateChannel = pgTable(
  "read_state_channel",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    lastReadMessageId: uuid("last_read_message_id").references(() => message.id, {
      onDelete: "set null",
    }),
    lastReadAt: timestamp("last_read_at").defaultNow().notNull(),
    lastReadMessageCreatedAt: timestamp("last_read_message_created_at"),
  },
  (table) => [
    uniqueIndex("read_state_channel_pk").on(table.userId, table.channelId),
    index("read_state_channel_channelId_idx").on(table.channelId),
  ],
);

export const readStateConversation = pgTable(
  "read_state_conversation",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    lastReadMessageId: uuid("last_read_message_id").references(() => message.id, {
      onDelete: "set null",
    }),
    lastReadAt: timestamp("last_read_at").defaultNow().notNull(),
    lastReadMessageCreatedAt: timestamp("last_read_message_created_at"),
  },
  (table) => [
    uniqueIndex("read_state_conversation_pk").on(table.userId, table.conversationId),
    index("read_state_conversation_conversationId_idx").on(table.conversationId),
  ],
);

export const readStateChannelRelations = relations(readStateChannel, ({ one }) => ({
  user: one(user, {
    fields: [readStateChannel.userId],
    references: [user.id],
  }),
  channel: one(channel, {
    fields: [readStateChannel.channelId],
    references: [channel.id],
  }),
  lastReadMessage: one(message, {
    fields: [readStateChannel.lastReadMessageId],
    references: [message.id],
  }),
}));

export const readStateConversationRelations = relations(readStateConversation, ({ one }) => ({
  user: one(user, {
    fields: [readStateConversation.userId],
    references: [user.id],
  }),
  conversation: one(conversation, {
    fields: [readStateConversation.conversationId],
    references: [conversation.id],
  }),
  lastReadMessage: one(message, {
    fields: [readStateConversation.lastReadMessageId],
    references: [message.id],
  }),
}));

import { pgTable, text, timestamp, uuid, boolean, uniqueIndex, index } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { user } from "./auth-schema.ts";
import { community } from "./communities.ts";

export const channel = pgTable(
  "channel",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => community.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isPrivate: boolean("is_private").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("channel_communityId_idx").on(table.communityId),
    index("channel_communityId_name_idx").on(table.communityId, table.name),
  ],
);

export const channelMember = pgTable(
  "channel_member",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("channel_member_unique_idx").on(table.channelId, table.userId),
    index("channel_member_userId_idx").on(table.userId),
  ],
);

export const channelRelations = relations(channel, ({ one, many }) => ({
  community: one(community, {
    fields: [channel.communityId],
    references: [community.id],
  }),
  members: many(channelMember),
}));

export const channelMemberRelations = relations(channelMember, ({ one }) => ({
  channel: one(channel, {
    fields: [channelMember.channelId],
    references: [channel.id],
  }),
  user: one(user, {
    fields: [channelMember.userId],
    references: [user.id],
  }),
}));

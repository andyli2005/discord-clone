import { pgTable, text, timestamp, uuid, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { user } from "./auth-schema.ts";

export const communityRoleEnum = pgEnum("community_role", ["owner", "admin", "member"]);

export const community = pgTable(
  "community",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("community_ownerId_idx").on(table.ownerId),
    uniqueIndex("community_name_unique_idx").on(table.name),
  ],
);

export const communityMember = pgTable(
  "community_member",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => community.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: communityRoleEnum("role").default("member").notNull(),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("community_member_unique_idx").on(table.communityId, table.userId),
    index("community_member_userId_idx").on(table.userId),
    index("community_member_communityId_joinedAt_idx").on(table.communityId, table.joinedAt),
  ],
);

export const communityRelations = relations(community, ({ one, many }) => ({
  owner: one(user, {
    fields: [community.ownerId],
    references: [user.id],
  }),
  members: many(communityMember),
}));

export const communityMemberRelations = relations(communityMember, ({ one }) => ({
  community: one(community, {
    fields: [communityMember.communityId],
    references: [community.id],
  }),
  user: one(user, {
    fields: [communityMember.userId],
    references: [user.id],
  }),
}));

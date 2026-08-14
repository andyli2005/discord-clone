import { pgTable, text, boolean, timestamp, integer } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { user } from "./auth-schema.ts";

export const profile = pgTable("profile", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  avatarUrl: text("avatar_url"),
  isAway: boolean("is_away").default(false).notNull(),
  awayMessage: text("away_message"),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const profileRelations = relations(profile, ({ one }) => ({
  user: one(user, {
    fields: [profile.userId],
    references: [user.id],
  }),
}));

// Ephemeral presence counters — shared across all workers via DB.
// Reset to zero on server start. connection_count tracks open sockets,
// active_count tracks sockets that have reported activity.
export const userPresence = pgTable("user_presence", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  connectionCount: integer("connection_count").notNull().default(0),
  activeCount: integer("active_count").notNull().default(0),
  isAway: boolean("is_away").notNull().default(false),
  awayMessage: text("away_message"),
  lastDisconnectedAt: timestamp("last_disconnected_at"),
});

import { pgTable, uuid, text, timestamp, numeric, jsonb, index } from "drizzle-orm/pg-core";

/**
 * 0076 (3B M1). Admin-owned building/location groups. Not customer-scoped: units of
 * different owners in one building may share a group. Customers never read this
 * table (RLS on, no grants); they see `properties.building_label` only.
 */
export const locationGroups = pgTable("location_groups", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  normalizedAddress: text("normalized_address").notNull(),
  latitude: numeric("latitude", { precision: 10, scale: 8 }),
  longitude: numeric("longitude", { precision: 11, scale: 8 }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  verifiedBy: text("verified_by"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** 0076. Append-only (trigger `protect_admin_audit_log`). */
export const adminAuditLog = pgTable("admin_audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  actor: text("actor").notNull(),
  entity: text("entity", { enum: ["customer", "property", "location_group", "activation", "calendar_feed", "calendar_job", "calendar_discrepancy", "price_override", "pay_override"] }).notNull(),
  entityId: uuid("entity_id").notNull(),
  action: text("action").notNull(),
  before: jsonb("before"),
  after: jsonb("after"),
  reason: text("reason"),
  requestId: text("request_id").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index("admin_audit_log_entity").on(t.entity, t.entityId, t.createdAt)]);

export type LocationGroup = typeof locationGroups.$inferSelect;
export type AdminAuditEntry = typeof adminAuditLog.$inferInsert;

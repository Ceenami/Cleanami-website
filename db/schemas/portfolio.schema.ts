import { pgTable, uuid, text, timestamp, numeric, jsonb, index, boolean, primaryKey } from "drizzle-orm/pg-core";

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

// 0080 also adds `location_groups.dispatch_enabled` (bool, default false). It is deliberately not
// declared above: every Drizzle read of location_groups would fail until 0080 is applied. Read and
// change it only through `lib/services/assignment/same-building-switch.ts`.

/**
 * 0080 (3B M4). A cleaner's planned window per unit on a same-building day. Written only by
 * `lib/services/assignment/same-building.ts`; the database verifies every window at commit
 * (guards + deferred `verify_cleaner_job_plan`). FK to `jobs_to_cleaners(job_id, cleaner_id)`
 * (deferrable, cascade) and the btree_gist EXCLUDE (no overlap, >= 10 min apart) live in the SQL.
 */
export const cleanerJobPlans = pgTable("cleaner_job_plans", {
  jobId: uuid("job_id").notNull(),
  cleanerId: uuid("cleaner_id").notNull(),
  plannedStart: timestamp("planned_start", { withTimezone: true }).notNull(),
  plannedEnd: timestamp("planned_end", { withTimezone: true }).notNull(),
  plannedBy: text("planned_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.jobId, t.cleanerId] })]);

/** 0080. Append-only record of every same-building switch change (global or per group). */
export const dispatchSwitchAudit = pgTable("dispatch_switch_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: text("scope", { enum: ["global", "location_group"] }).notNull(),
  locationGroupId: uuid("location_group_id").references(() => locationGroups.id),
  enabled: boolean("enabled").notNull(),
  actor: text("actor").notNull(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export type LocationGroup = typeof locationGroups.$inferSelect;
export type AdminAuditEntry = typeof adminAuditLog.$inferInsert;

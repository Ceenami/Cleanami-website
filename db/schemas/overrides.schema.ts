import { pgTable, uuid, text, integer, date, timestamp, index } from "drizzle-orm/pg-core";
import { properties } from "./properties.schema";
import { jobs } from "./jobs.schema";
import { cleaners } from "./cleaners.schema";
import { users } from "./users.schema";

/**
 * 0081 (3B M3, PRD §8.9). Price overrides. Append-only except one revoke; the SQL
 * guard `guard_price_override` enforces rental-only, "price is locked", promo vs
 * job_total, legacy coexistence and the cutover rules, and `audit_money_override`
 * writes `admin_audit_log` for every create/revoke. Partial unique indexes (live rows)
 * live in the migration only.
 */
export const priceOverrides = pgTable("price_overrides", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: text("scope", { enum: ["property", "job"] }).notNull(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  jobId: uuid("job_id").references(() => jobs.id),
  component: text("component", { enum: ["base", "pet", "laundry", "hot_tub_service", "hot_tub_drain", "job_total"] }).notNull(),
  amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(),
  effectiveFrom: date("effective_from").notNull(),
  source: text("source", { enum: ["admin", "cutover"] }).notNull().default("admin"),
  clientConfirmation: text("client_confirmation"),
  legacyCents: integer("legacy_cents"),
  createdBy: text("created_by").notNull(),
  createdByUserId: uuid("created_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  requestId: text("request_id").unique(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedBy: text("revoked_by"),
  revokeReason: text("revoke_reason"),
  revokeRequestId: text("revoke_request_id").unique(),
}, (t) => [index("price_overrides_property").on(t.propertyId, t.createdAt)]);

/** 0081. Cleaner pay overrides, authorized separately from price (B-D15). */
export const payOverrides = pgTable("pay_overrides", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: text("scope", { enum: ["property", "job"] }).notNull(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  jobId: uuid("job_id").references(() => jobs.id),
  cleanerId: uuid("cleaner_id").references(() => cleaners.id),
  amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(),
  enginePayCents: integer("engine_pay_cents"),
  approvedBy: text("approved_by").notNull(),
  approvedByUserId: uuid("approved_by_user_id").notNull().references(() => users.id),
  approverRole: text("approver_role", { enum: ["admin", "super_admin"] }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  requestId: text("request_id").unique(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedBy: text("revoked_by"),
  revokeReason: text("revoke_reason"),
  revokeRequestId: text("revoke_request_id").unique(),
}, (t) => [index("pay_overrides_property").on(t.propertyId, t.createdAt)]);

export type PriceOverride = typeof priceOverrides.$inferSelect;
export type PayOverride = typeof payOverrides.$inferSelect;

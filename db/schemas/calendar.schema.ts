import { pgTable, uuid, text, timestamp, integer, date, jsonb, index, primaryKey } from "drizzle-orm/pg-core";
import { properties } from "./properties.schema";
import { jobs } from "./jobs.schema";

/**
 * 0078 (3B M2). One active feed per unit (partial unique `calendar_feeds_one_active`).
 * `properties.ical_url` mirrors the active feed's URL; write feeds only through
 * `lib/services/calendar/feeds.service.ts`.
 */
export const calendarFeeds = pgTable("calendar_feeds", {
  id: uuid("id").primaryKey().defaultRandom(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  url: text("url").notNull(),
  normalizedUrl: text("normalized_url").notNull(),
  source: text("source", { enum: ["airbnb", "vrbo", "booking", "channel_manager", "unknown"] }).notNull(),
  blockHandling: text("block_handling", { enum: ["skip_identified", "create_all"] }).notNull(),
  state: text("state", { enum: ["active", "replaced"] }).default("active").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
  replacedBy: text("replaced_by"),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").default(0).notNull(),
  failingSince: timestamp("failing_since", { withTimezone: true }),
  failureAlertedAt: timestamp("failure_alerted_at", { withTimezone: true }),
});

/** 0078. Latest successful snapshot of a feed. Holds no SUMMARY/DESCRIPTION (guest names). */
export const calendarFeedEvents = pgTable("calendar_feed_events", {
  feedId: uuid("feed_id").notNull().references(() => calendarFeeds.id, { onDelete: "cascade" }),
  rawUid: text("raw_uid").notNull(),
  recurrenceId: text("recurrence_id").default("").notNull(),
  dateType: text("date_type", { enum: ["date", "date-time"] }).notNull(),
  startAt: timestamp("start_at", { withTimezone: true }).notNull(),
  endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  startDay: date("start_day"),
  endDay: date("end_day"),
  classification: text("classification", { enum: ["reservation", "block", "cancelled", "unknown"] }).notNull(),
  sequence: integer("sequence").default(0).notNull(),
  seenAt: timestamp("seen_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.feedId, t.rawUid, t.recurrenceId] })]);

/**
 * 0078. A calendar job's reservation identity and the customer's "Keep" pin. The
 * row is created by trigger `link_calendar_job` with the job; `raw_key` changes
 * only when a replacement feed is re-matched (FR-A5.2).
 */
export const calendarJobLinks = pgTable("calendar_job_links", {
  jobId: uuid("job_id").primaryKey().references(() => jobs.id, { onDelete: "cascade" }),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  feedId: uuid("feed_id").references(() => calendarFeeds.id),
  rawKey: text("raw_key").notNull(),
  pinnedAt: timestamp("pinned_at", { withTimezone: true }),
  pinnedBy: text("pinned_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index("calendar_job_links_property_key").on(t.propertyId, t.rawKey)]);

/** 0079. Append-only record of a feed replacement (FR-A5.1). */
export const calendarFeedChanges = pgTable("calendar_feed_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  oldFeedId: uuid("old_feed_id").references(() => calendarFeeds.id),
  newFeedId: uuid("new_feed_id").notNull().references(() => calendarFeeds.id),
  actor: text("actor").notNull(),
  oldEvents: jsonb("old_events").notNull().default([]),
  oldJobs: jsonb("old_jobs").notNull().default([]),
  summary: jsonb("summary").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const DISCREPANCY_KINDS = ["missing_from_new_feed", "ambiguous_match", "missing_assigned", "date_changed_issued"] as const;
export const DISCREPANCY_STATES = ["open", "keep_requested", "remove_requested", "resolved_kept", "resolved_removed", "resolved_rematched"] as const;
/** States that hold a job under review (FR-A5.3). Partial unique index on these. */
export const UNRESOLVED_DISCREPANCY_STATES = ["open", "keep_requested", "remove_requested"] as const;

/** 0079. Calendar Discrepancy — Review Required (FR-A5.2-A5.5). Guarded transitions. */
export const calendarDiscrepancies = pgTable("calendar_discrepancies", {
  id: uuid("id").primaryKey().defaultRandom(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  jobId: uuid("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  feedChangeId: uuid("feed_change_id").references(() => calendarFeedChanges.id),
  kind: text("kind", { enum: DISCREPANCY_KINDS }).notNull(),
  oldSnapshot: jsonb("old_snapshot").$type<Record<string, unknown>>().notNull(),
  candidates: jsonb("candidates").$type<DiscrepancyCandidate[]>().notNull().default([]),
  state: text("state", { enum: DISCREPANCY_STATES }).default("open").notNull(),
  requestedBy: text("requested_by"),
  requestedAt: timestamp("requested_at", { withTimezone: true }),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolutionReason: text("resolution_reason"),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  alerted72hAt: timestamp("alerted_72h_at", { withTimezone: true }),
  alerted24hAt: timestamp("alerted_24h_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index("calendar_discrepancies_property_state").on(t.propertyId, t.state)]);

/** A new-feed event offered for re-matching. Dates only; never guest text. */
export type DiscrepancyCandidate = { key: string; start: string; deadline: string; cleanDay: string };
export type CalendarFeed = typeof calendarFeeds.$inferSelect;
export type CalendarDiscrepancy = typeof calendarDiscrepancies.$inferSelect;

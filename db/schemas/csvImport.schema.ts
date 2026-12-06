import { pgTable, uuid, text, timestamp, integer, jsonb, index } from "drizzle-orm/pg-core";
import { customers } from "./customers.schema";

/**
 * 0083 (3B M5). One row per previewed CSV unit file (FR-A3.4). The file is never
 * stored; `result` holds per-row outcomes without credential columns. Guarded by
 * trigger `guard_csv_import_batch`: previewed -> committed | failed, then frozen.
 */
export const csvImportBatches = pgTable("csv_import_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  customerId: uuid("customer_id").notNull().references(() => customers.id),
  actor: text("actor").notNull(),
  fileSha256: text("file_sha256").notNull(),
  rowCount: integer("row_count").notNull(),
  created: integer("created").default(0).notNull(),
  updated: integer("updated").default(0).notNull(),
  unchanged: integer("unchanged").default(0).notNull(),
  errors: integer("errors").default(0).notNull(),
  processedRows: integer("processed_rows").default(0).notNull(),
  state: text("state", { enum: ["previewed", "committed", "failed"] }).default("previewed").notNull(),
  result: jsonb("result").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  committedAt: timestamp("committed_at", { withTimezone: true }),
}, (t) => [index("csv_import_batches_customer").on(t.customerId, t.createdAt)]);

export type CsvImportBatch = typeof csvImportBatches.$inferSelect;

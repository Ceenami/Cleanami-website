import { pgTable, text, integer, timestamp } from "drizzle-orm/pg-core";

/**
 * Small admin-editable key→int config store (task 1.9). Kept distinct from the
 * dashboard-managed `app_settings` table. Holds `first_clean_discount_percent`,
 * `promo_codes_enabled` (1 = on / 0 = off, default on when unset), and
 * `same_building_dispatch_enabled`.
 */
export const platformConfig = pgTable("platform_config", {
  key: text("key").primaryKey(),
  intValue: integer("int_value"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

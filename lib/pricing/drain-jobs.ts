import { sql } from "drizzle-orm";

/**
 * 3B M3: which drain ("deep_clean") jobs count as a drain that is scheduled or done,
 * for the drain plan and the overdue check. A drain job counts when its clean day is
 * today or later (Eastern), or when the work happened (in progress through completed;
 * its evidence moves the 0082 anchor). A past drain job still unassigned/assigned was
 * missed: it must neither hide the overdue alert nor push the next drain a cadence out.
 * A past drain waiting on evidence still counts, so late evidence never doubles a drain.
 */
export const DRAIN_HAPPENS_SQL = sql`(status::text in ('in-progress', 'completed_pending_evidence', 'awaiting_capture', 'completed')
  or (status::text in ('unassigned', 'assigned')
      and (check_in_time at time zone 'America/New_York')::date >= (clock_timestamp() at time zone 'America/New_York')::date))`;

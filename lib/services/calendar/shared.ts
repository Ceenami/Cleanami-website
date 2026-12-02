import "server-only";
import { formatInTimeZone } from "date-fns-tz";

/** Thrown for refusals the admin or customer can act on; `status` is the HTTP code. */
export class CalendarError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
    this.name = "CalendarError";
  }
}

/**
 * T-53: Drizzle wraps driver errors ("Failed query: <sql> params: ..."); the RAISE
 * text is on the cause chain. Returns the innermost real message, never the SQL.
 */
export function errorChainText(error: unknown): string {
  let found = "";
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++)
    if (e instanceof Error && e.message && !/^Failed query:/.test(e.message)) found = e.message;
  return found.slice(0, 300) || "The database refused the change";
}

/** "Unit 4B · 1510 Orange Tree Dr" for a unit, the address for a house. */
export const unitName = (p: { unitLabel?: string | null; address: string }) =>
  [p.unitLabel && `Unit ${p.unitLabel}`, p.address].filter(Boolean).join(" · ");

export const easternWhen = (d: Date | string) =>
  formatInTimeZone(new Date(d), "America/New_York", "EEE d MMM yyyy, h:mm a");
export const easternDay = (d: Date | string) =>
  formatInTimeZone(new Date(d), "America/New_York", "EEE d MMM yyyy");

/** Every job status from which a calendar change may still act (not started). */
export const LIVE_JOB_STATUSES = ["unassigned", "assigned"] as const;

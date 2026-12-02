import "server-only";
import { formatInTimeZone } from "date-fns-tz";

/** Thrown for refusals the admin or customer can act on; `status` is the HTTP code. */
export class CalendarError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
    this.name = "CalendarError";
  }
}

/** T-53: Drizzle wraps driver errors; the RAISE text is on the cause chain. */
export function errorChainText(error: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++)
    if (e instanceof Error) parts.push(e.message);
  return parts.join(" | ") || "Unknown error";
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

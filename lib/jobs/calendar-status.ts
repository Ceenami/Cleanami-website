/**
 * Phase 3B M5 portfolio calendar status groups (PRD FR-A6.3; client N-B6 "unit/date/status
 * filters"). Shared by the customer and admin calendars and their APIs. Pure.
 */
export const CALENDAR_STATUS_GROUPS = {
  scheduled: ["unassigned"],
  assigned: ["assigned"],
  in_progress: ["in-progress"],
  completed: ["completed_pending_evidence", "awaiting_capture", "completed"],
  canceled: ["canceled"],
} as const;
export type CalendarStatusGroup = keyof typeof CALENDAR_STATUS_GROUPS;
export const CALENDAR_STATUS_LABELS: Record<CalendarStatusGroup, string> = {
  scheduled: "Scheduled", assigned: "Cleaner assigned", in_progress: "In progress", completed: "Completed", canceled: "Canceled",
};
export const isCalendarStatusGroup = (v: unknown): v is CalendarStatusGroup =>
  typeof v === "string" && Object.hasOwn(CALENDAR_STATUS_GROUPS, v);
export function calendarStatusGroup(status: string | null | undefined): CalendarStatusGroup {
  for (const [group, list] of Object.entries(CALENDAR_STATUS_GROUPS)) if ((list as readonly string[]).includes(status ?? "")) return group as CalendarStatusGroup;
  return "scheduled";
}

/** FR-A6.1: at most 62 Eastern days per request. */
export const CALENDAR_MAX_DAYS = 62;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Validates an inclusive Eastern day range; returns the day count or an error message. */
export function calendarRange(from: string | null, to: string | null): { ok: true; from: string; to: string; days: number } | { ok: false; error: string } {
  if (!from || !to || !DAY.test(from) || !DAY.test(to)) return { ok: false, error: "Give from and to as YYYY-MM-DD." };
  const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || new Date(a).toISOString().slice(0, 10) !== from || new Date(b).toISOString().slice(0, 10) !== to)
    return { ok: false, error: "Give real calendar dates." };
  const days = Math.round((b - a) / 86_400_000) + 1;
  if (days < 1) return { ok: false, error: "The end date is before the start date." };
  if (days > CALENDAR_MAX_DAYS) return { ok: false, error: `Show at most ${CALENDAR_MAX_DAYS} days at a time.` };
  return { ok: true, from, to, days };
}
/** The Eastern day after `day` (exclusive end of a range). */
export const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

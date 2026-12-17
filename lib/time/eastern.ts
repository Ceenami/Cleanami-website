import { fromZonedTime } from "date-fns-tz";

const EASTERN_TZ = "America/New_York";

/**
 * Midnight at the start of the current calendar day in US Eastern (property /
 * ops timezone), as a UTC instant: 04:00Z during EDT and 05:00Z during EST.
 */
export function getStartOfTodayEastern(reference = new Date()): Date {
  return getStartOfEasternDay(0, reference);
}

/**
 * Midnight Eastern at the start of the calendar day `days` after today.
 * Counts calendar days, not 24-hour blocks, so a DST change in between still
 * lands on midnight (unlike `addDays(getStartOfTodayEastern(), days)`).
 */
export function getStartOfEasternDay(days: number, reference = new Date()): Date {
  const [y, m, d] = toEasternDateString(reference).split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  return fromZonedTime(`${target}T00:00:00`, EASTERN_TZ);
}

/**
 * `YYYY-MM-DD` for the Eastern calendar day an instant falls on.
 *
 * Availability is stored per calendar date, so the day has to be derived in the
 * ops timezone. Slicing an ISO string instead reads the UTC date, which lands on
 * the following day for any job scheduled after 8pm Eastern.
 */
export function toEasternDateString(date: Date): string {
  return date.toLocaleDateString("en-CA", { timeZone: EASTERN_TZ });
}

export function getEasternTimeZone() {
  return EASTERN_TZ;
}

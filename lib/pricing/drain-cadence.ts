/**
 * Phase 3B M3 hot-tub drain cadence (PRD §8.10; client N-D5, S23 §04, S23 T12).
 * Pure: Eastern day strings (YYYY-MM-DD) only.
 *
 * - Anchor = the last drain whose final evidence is complete (0082
 *   `properties.last_drain_completed_at`); with none recorded, the subscription start.
 * - Feeds create months of jobs at once, so a drain already scheduled on a live job
 *   (not canceled) also counts as the latest drain for later cleans (M3-Q2).
 * - A clean is drain-due when it is at least one cadence after that latest drain, and
 *   no live drain job sits less than one cadence after it (a booking inserted before an
 *   existing drain job never makes two drains close together).
 * - A canceled drain job no longer counts, so the next clean created after it takes
 *   the drain; jobs already issued keep their frozen terms (M3-Q1).
 * - Overdue: nothing completed or scheduled by anchor + cadence + 14 days (FR-A10.4).
 */
export const DRAIN_CADENCE_DAYS = {
  "4_weeks": 28,
  "6_weeks": 42,
  "2_months": 56,
  "3_months": 84,
  "4_months": 112,
} as const;
export type DrainCadence = keyof typeof DRAIN_CADENCE_DAYS;
export const DRAIN_OVERDUE_GRACE_DAYS = 14;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function toDayNumber(day: string): number {
  if (!DAY.test(day)) throw new Error(`Invalid day ${day}`);
  return Math.round(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86_400_000);
}
export function addDays(day: string, n: number): string {
  return new Date((toDayNumber(day) + n) * 86_400_000).toISOString().slice(0, 10);
}
export function daysBetween(from: string, to: string): number {
  return toDayNumber(to) - toDayNumber(from);
}
export function cadenceDays(cadence: string | null | undefined): number | null {
  return cadence && cadence in DRAIN_CADENCE_DAYS ? DRAIN_CADENCE_DAYS[cadence as DrainCadence] : null;
}

export type DrainUnit = {
  /** The unit sells a periodic drain: has_hot_tub AND needs_drain AND a cadence (M3-Q3). */
  hasHotTub: boolean;
  hotTubDrain: boolean;
  cadence: string | null;
  lastCompletedDrain: string | null;
  subscriptionStart: string;
};

/** Is the clean on `cleanDay` the drain-due turnover? `liveDrainDays` = clean days of
 * this unit's other non-canceled drain jobs (completed ones included). */
export function isDrainDue(unit: DrainUnit, cleanDay: string, liveDrainDays: readonly string[]): boolean {
  const days = cadenceDays(unit.cadence);
  if (!unit.hasHotTub || !unit.hotTubDrain || !days) return false;
  const before = liveDrainDays.filter((d) => d < cleanDay);
  const latest = [unit.lastCompletedDrain, ...before].filter((d): d is string => !!d).sort().pop() ?? unit.subscriptionStart;
  if (daysBetween(latest, cleanDay) < days) return false;
  return !liveDrainDays.some((d) => d >= cleanDay && daysBetween(cleanDay, d) < days);
}

/** Due-ness for a batch of new cleans, in day order, each seeing the drains planned before it. */
export function planDrains(unit: DrainUnit, cleanDays: readonly string[], liveDrainDays: readonly string[]): Map<string, boolean> {
  const planned = [...liveDrainDays];
  const out = new Map<string, boolean>();
  for (const day of [...new Set(cleanDays)].sort()) {
    const due = isDrainDue(unit, day, planned);
    out.set(day, due);
    if (due) planned.push(day);
  }
  return out;
}

/** FR-A10.4: no drain completed or scheduled by anchor + cadence + 14 days. Returns the
 * day the drain became overdue, or null. */
export function drainOverdueSince(unit: DrainUnit, today: string, liveDrainDays: readonly string[]): string | null {
  const days = cadenceDays(unit.cadence);
  if (!unit.hasHotTub || !unit.hotTubDrain || !days) return null;
  const anchor = unit.lastCompletedDrain ?? unit.subscriptionStart;
  const dueBy = addDays(anchor, days + DRAIN_OVERDUE_GRACE_DAYS);
  if (today <= dueBy) return null;
  if (liveDrainDays.some((d) => d > anchor && d <= dueBy)) return null;
  return addDays(dueBy, 1);
}

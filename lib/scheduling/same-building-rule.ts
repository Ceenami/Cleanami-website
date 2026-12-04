/**
 * Same-building dispatch predicate (PRD v1.2 §8.7 A7, FR-A7.1/A7.4), the pure TypeScript mirror of
 * `public.same_building_day_eval(jsonb)` in migration 0080. Same facts in, same answer out: the
 * parity test runs both on random facts. Change one only together with the other.
 *
 * May a cleaner hold one more working job (primary / laundry lead) on an Eastern day that already
 * has other working jobs? Yes only when every job that day is a solo rental unit in ONE verified,
 * dispatch-enabled location group, nothing is started, there is no standby role or offer-only
 * commitment that day, and the day fits: each unit inside its own [check-in, deadline], at least
 * 10 minutes between units, and Σ unit minutes + 10 × (units − 1) ≤ 540.
 *
 * Without a target window this is a PREVIEW (order-independent conditions only; the planner and
 * the commit-time guard do the rest). With one it VERIFIES every stored window.
 */

export const TRANSITION_MINUTES = 10;
export const DAILY_CAP_MINUTES = 540;
/** Today's fallback when a job has no expected hours (SQL: COALESCE(expected_hours, 4)). */
export const DEFAULT_JOB_HOURS = 4;

export type PlanWindow = { start: string | Date; end: string | Date };

export type DayJobFacts = {
  jobId: string;
  rental: boolean;
  team: boolean;
  started: boolean;
  groupId: string | null;
  checkIn: string | Date | null;
  checkOut: string | Date | null;
  hours: number | string | null;
  window: PlanWindow | null;
};

export type SameBuildingDayFacts = {
  switchOn: boolean;
  target: DayJobFacts & { role: string; standby: boolean; groupEnabled: boolean };
  others: DayJobFacts[];
  standbySameDay: boolean;
  offerOnlySameDay: boolean;
};

export type SameBuildingRefusal =
  | "not_working_role"
  | "switch_off"
  | "not_rental_job"
  | "no_location_group"
  | "group_not_enabled"
  | "standby_candidate"
  | "job_started"
  | "team_job"
  | "standby_same_day"
  | "offer_only_commitment"
  | "other_job_started"
  | "different_location_group"
  | "job_unschedulable"
  | "unit_window_too_short"
  | "exceeds_daily_cap"
  | "missing_window"
  | "window_outside_job"
  | "transition_gap";

const MINUTE = 60_000;

/** SQL `same_building_job_minutes`: ceil(hours × 60), null or ≤ 0 = 4 h. Exact for numeric(4,2). */
export function jobMinutes(hours: number | string | null | undefined): number {
  const h = hours === null || hours === undefined || hours === "" ? NaN : Number(hours);
  const value = Number.isFinite(h) && h > 0 ? h : DEFAULT_JOB_HOURS;
  return Math.ceil(Math.round(value * 60 * 1e9) / 1e9);
}

/** SQL `same_building_team_size`: a number, null = manual staffing (treated as a team), else 1. */
export function teamSizeOf(snapshot: unknown): number {
  const value = (snapshot as { teamSize?: unknown } | null | undefined)?.teamSize;
  if (typeof value === "number") return value;
  if (value === null && snapshot && Object.prototype.hasOwnProperty.call(snapshot, "teamSize")) return 99;
  return 1;
}

const ms = (value: string | Date) => (value instanceof Date ? value.getTime() : Date.parse(value));

export function evaluateSameBuildingDay(facts: SameBuildingDayFacts): SameBuildingRefusal | null {
  const t = facts.target;
  if (t.role !== "primary" && t.role !== "laundry_lead") return "not_working_role";
  if (!facts.switchOn) return "switch_off";
  if (!t.rental) return "not_rental_job";
  if (t.groupId == null) return "no_location_group";
  if (!t.groupEnabled) return "group_not_enabled";
  if (t.standby) return "standby_candidate";
  if (t.started) return "job_started";
  if (t.team) return "team_job";
  if (facts.standbySameDay) return "standby_same_day";
  if (facts.offerOnlySameDay) return "offer_only_commitment";
  const others = facts.others;
  if (others.some((o) => !o.rental)) return "not_rental_job";
  if (others.some((o) => o.started)) return "other_job_started";
  if (others.some((o) => o.team)) return "team_job";
  if (others.some((o) => o.groupId !== t.groupId)) return "different_location_group";
  const all: DayJobFacts[] = [t, ...others];
  let total = 0;
  for (const job of all) {
    if (job.checkIn == null || job.checkOut == null) return "job_unschedulable";
    const minutes = jobMinutes(job.hours);
    if (ms(job.checkIn) + minutes * MINUTE > ms(job.checkOut)) return "unit_window_too_short";
    total += minutes;
  }
  if (total + TRANSITION_MINUTES * (all.length - 1) > DAILY_CAP_MINUTES) return "exceeds_daily_cap";
  if (!t.window) return null; // preview
  if (all.some((job) => !job.window)) return "missing_window";
  for (const job of all) {
    const w = job.window!;
    if (ms(w.start) < ms(job.checkIn!) || ms(w.end) > ms(job.checkOut!) || ms(w.end) - ms(w.start) < jobMinutes(job.hours) * MINUTE)
      return "window_outside_job";
  }
  const windows = all.map((job) => ({ s: ms(job.window!.start), e: ms(job.window!.end) })).sort((a, b) => a.s - b.s || a.e - b.e);
  let prevEnd: number | null = null;
  for (const w of windows) {
    if (prevEnd !== null && w.s < prevEnd + TRANSITION_MINUTES * MINUTE) return "transition_gap";
    prevEnd = prevEnd === null ? w.e : Math.max(prevEnd, w.e);
  }
  return null;
}

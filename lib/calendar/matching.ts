import type { PlannedEvent } from "./events";

/**
 * Phase 3B M2, FR-A5.2 (N-B3): match each old future job to the replacement feed.
 * 1. same reservation key (same platform);
 * 2. exactly one new event with the same clean (checkout) day AND next-arrival day;
 * 3. one candidate within ±1 day, or several → ambiguous;
 * 4. none → missing.
 * A new event is never claimed by two jobs: a shared confident match is ambiguous.
 */
export type OldJob = {
  jobId: string;
  key: string;
  /** Eastern clean day of the job (from the old feed's event when known). */
  cleanDay: string;
  /** Next guest's arrival day from the old feed, or null when unknown/none. */
  nextArrivalDay: string | null;
  /** True when both days come from the old feed's snapshot. */
  known: boolean;
};
export type MatchResult =
  | { jobId: string; kind: "same_key"; key: string }
  | { jobId: string; kind: "confident"; key: string }
  | { jobId: string; kind: "ambiguous"; keys: string[] }
  | { jobId: string; kind: "missing" };

const dayNumber = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86_400_000;

export function matchReplacement(oldJobs: readonly OldJob[], events: readonly PlannedEvent[]): MatchResult[] {
  const byKey = new Map(events.map((e) => [e.key, e]));
  const sameKey = new Set(oldJobs.filter((j) => byKey.has(j.key)).map((j) => j.key));
  const open = events.filter((e) => !sameKey.has(e.key));
  const draft = oldJobs.map((job): MatchResult => {
    if (byKey.has(job.key)) return { jobId: job.jobId, kind: "same_key", key: job.key };
    const exact = job.known ? open.filter((e) => e.cleanDay === job.cleanDay && e.nextArrivalDay === job.nextArrivalDay) : [];
    if (exact.length === 1) return { jobId: job.jobId, kind: "confident", key: exact[0].key };
    const near = open.filter((e) => Math.abs(dayNumber(e.cleanDay) - dayNumber(job.cleanDay)) <= 1);
    return near.length ? { jobId: job.jobId, kind: "ambiguous", keys: near.map((e) => e.key) } : { jobId: job.jobId, kind: "missing" };
  });
  const claims = new Map<string, number>();
  for (const m of draft) if (m.kind === "confident") claims.set(m.key, (claims.get(m.key) ?? 0) + 1);
  return draft.map((m) => (m.kind === "confident" && claims.get(m.key)! > 1 ? { jobId: m.jobId, kind: "ambiguous", keys: [m.key] } : m));
}

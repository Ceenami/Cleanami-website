import { toEasternDateString } from "@/lib/time/eastern";

/**
 * Same-building sequential day planner (PRD FR3.2).
 *
 * Answers one question: can ONE cleaner (or one team moving together) work
 * these units back to back on one day, meeting every guest deadline, inside
 * the daily cap? If yes it returns the order and the planned start/end of
 * each unit; if no it returns a single machine-readable reason.
 *
 * Pure: no database, no clock, no environment. The assignment engine and the
 * guards are meant to call the same function so they can never disagree.
 *
 * What the caller must already have decided:
 * - the jobs are in the same building (there is no building model yet);
 * - `readyAt` is when the unit can be entered (the job's start, i.e. the
 *   previous guest's checkout) and `deadline` is the next guest's arrival
 *   (the job's `checkOutTime`).
 *
 * Every number the client has not confirmed is a setting, not a constant:
 * the between-unit transition (10 min in the PRD), the daily cap (9 h), a
 * separate deadline safety buffer (question 5) and how a team's elapsed time
 * relates to the stored per-cleaner hours (question 6 / decision D6).
 */

export type TeamElapsedRule =
  /** Elapsed time = stored hours per cleaner. Today's SQL assumption. */
  | "per_cleaner_hours"
  /** Elapsed time = stored hours ÷ team size. Pending client answer (D6). */
  | "split_across_team";

export type DailyCapMeasure =
  /** Time on the clock: unit work plus transitions; idle waits not counted. */
  | "working"
  /** First planned start to last planned end, waits included. */
  | "span";

export type BuildingDaySettings = {
  transitionBufferMinutes: number;
  dailyCapMinutes: number;
  dailyCapMeasure: DailyCapMeasure;
  /** Minimum gap between a unit's planned end and its guest deadline. */
  deadlineBufferMinutes: number;
  teamElapsed: TeamElapsedRule;
  /** Exhaustive order search is n!; beyond this the plan is refused. */
  maxJobs: number;
};

export const DEFAULT_BUILDING_DAY_SETTINGS: Readonly<BuildingDaySettings> =
  Object.freeze({
    transitionBufferMinutes: 10,
    dailyCapMinutes: 9 * 60,
    dailyCapMeasure: "working",
    deadlineBufferMinutes: 0,
    teamElapsed: "per_cleaner_hours",
    maxJobs: 8,
  });

export type BuildingDayJob = {
  id: string;
  readyAt: Date;
  deadline: Date;
  /** As stored on the job (`expected_hours`): hours per cleaner. */
  expectedHoursPerCleaner: number;
  teamSize: number;
};

export type BuildingDayInput = {
  jobs: readonly BuildingDayJob[];
  /** The cleaner's own window for the day, if known. */
  availableFrom?: Date;
  availableUntil?: Date;
  settings?: Partial<BuildingDaySettings>;
};

export type PlannedUnit = {
  jobId: string;
  plannedStart: Date;
  plannedEnd: Date;
  elapsedMinutes: number;
  /** Minutes between planned end and the guest deadline (after buffer). */
  slackMinutes: number;
};

export type BuildingDayRejection =
  | "invalid_settings"
  | "invalid_job"
  | "duplicate_job"
  | "multiple_days"
  | "too_many_jobs"
  | "unit_window_too_short"
  | "exceeds_daily_cap"
  | "no_feasible_order";

export type BuildingDayPlan =
  | {
      ok: true;
      schedule: PlannedUnit[];
      workingMinutes: number;
      spanMinutes: number;
      settings: BuildingDaySettings;
    }
  | {
      ok: false;
      reason: BuildingDayRejection;
      jobId?: string;
      detail: string;
      settings: BuildingDaySettings;
    };

const MINUTE = 60_000;

/** Whole minutes, rounded up: a plan must never be optimistic. */
export function elapsedMinutesFor(
  job: Pick<BuildingDayJob, "expectedHoursPerCleaner" | "teamSize">,
  rule: TeamElapsedRule,
): number {
  const hours =
    rule === "split_across_team"
      ? job.expectedHoursPerCleaner / job.teamSize
      : job.expectedHoursPerCleaner;
  // Rounded to 1e-9 first so 4.3 h is 258 min, not 259 from float error.
  return Math.ceil(Math.round(hours * 60 * 1e9) / 1e9);
}

function settingsError(s: BuildingDaySettings): string | null {
  const nonNegative = [
    ["transitionBufferMinutes", s.transitionBufferMinutes],
    ["deadlineBufferMinutes", s.deadlineBufferMinutes],
  ] as const;
  for (const [name, value] of nonNegative) {
    if (!Number.isFinite(value) || value < 0) return `${name} must be >= 0`;
  }
  if (!Number.isFinite(s.dailyCapMinutes) || s.dailyCapMinutes <= 0)
    return "dailyCapMinutes must be > 0";
  if (!Number.isInteger(s.maxJobs) || s.maxJobs < 1 || s.maxJobs > 10)
    return "maxJobs must be an integer from 1 to 10";
  if (s.dailyCapMeasure !== "working" && s.dailyCapMeasure !== "span")
    return "dailyCapMeasure is not recognised";
  if (s.teamElapsed !== "per_cleaner_hours" && s.teamElapsed !== "split_across_team")
    return "teamElapsed is not recognised";
  return null;
}

function jobError(job: BuildingDayJob): string | null {
  if (!job.id) return "job id is missing";
  if (!(job.readyAt instanceof Date) || !Number.isFinite(+job.readyAt))
    return "readyAt is not a valid date";
  if (!(job.deadline instanceof Date) || !Number.isFinite(+job.deadline))
    return "deadline is not a valid date";
  if (+job.deadline <= +job.readyAt) return "deadline is not after readyAt";
  if (!Number.isFinite(job.expectedHoursPerCleaner) || job.expectedHoursPerCleaner <= 0)
    return "expectedHoursPerCleaner must be > 0";
  if (!Number.isInteger(job.teamSize) || job.teamSize < 1)
    return "teamSize must be a positive integer";
  return null;
}

type Prepared = {
  job: BuildingDayJob;
  elapsedMs: number;
  /** Latest allowed planned end: deadline minus the deadline buffer. */
  latestEndMs: number;
};

export function planBuildingDay(input: BuildingDayInput): BuildingDayPlan {
  const settings: BuildingDaySettings = {
    ...DEFAULT_BUILDING_DAY_SETTINGS,
    ...input.settings,
  };
  const reject = (
    reason: BuildingDayRejection,
    detail: string,
    jobId?: string,
  ): BuildingDayPlan => ({ ok: false, reason, detail, jobId, settings });

  const badSettings = settingsError(settings);
  if (badSettings) return reject("invalid_settings", badSettings);

  const jobs = input.jobs;
  if (jobs.length === 0)
    return { ok: true, schedule: [], workingMinutes: 0, spanMinutes: 0, settings };

  const seen = new Set<string>();
  for (const job of jobs) {
    const error = jobError(job);
    if (error) return reject("invalid_job", error, job.id || undefined);
    if (seen.has(job.id)) return reject("duplicate_job", "job listed twice", job.id);
    seen.add(job.id);
  }

  const days = new Set(jobs.map((job) => toEasternDateString(job.readyAt)));
  if (days.size > 1)
    return reject("multiple_days", `jobs start on ${[...days].sort().join(", ")} (Eastern)`);

  if (jobs.length > settings.maxJobs)
    return reject("too_many_jobs", `${jobs.length} jobs; at most ${settings.maxJobs} are planned`);

  const fromMs = input.availableFrom ? +input.availableFrom : -Infinity;
  const untilMs = input.availableUntil ? +input.availableUntil : Infinity;
  if (Number.isNaN(fromMs) || Number.isNaN(untilMs) || fromMs >= untilMs)
    return reject("invalid_settings", "cleaner availability window is invalid");

  const transitionMs = settings.transitionBufferMinutes * MINUTE;
  const prepared: Prepared[] = jobs.map((job) => ({
    job,
    elapsedMs: elapsedMinutesFor(job, settings.teamElapsed) * MINUTE,
    latestEndMs: Math.min(+job.deadline - settings.deadlineBufferMinutes * MINUTE, untilMs),
  }));

  // A unit that cannot fit even alone explains the failure better than
  // "no feasible order", so it is reported first.
  for (const p of prepared) {
    if (Math.max(+p.job.readyAt, fromMs) + p.elapsedMs > p.latestEndMs)
      return reject(
        "unit_window_too_short",
        `needs ${p.elapsedMs / MINUTE} min; the window allows ${Math.max(
          0,
          Math.floor((p.latestEndMs - Math.max(+p.job.readyAt, fromMs)) / MINUTE),
        )}`,
        p.job.id,
      );
  }

  const capMs = settings.dailyCapMinutes * MINUTE;
  const workingMs =
    prepared.reduce((sum, p) => sum + p.elapsedMs, 0) + transitionMs * (prepared.length - 1);
  // Working time does not depend on order, so it is checked once.
  if (settings.dailyCapMeasure === "working" && workingMs > capMs)
    return reject(
      "exceeds_daily_cap",
      `${workingMs / MINUTE} working min exceeds the ${settings.dailyCapMinutes} min cap`,
    );

  // Deterministic search order: earliest deadline first, then id. For a fixed
  // order, starting each unit as early as possible is optimal for both the
  // deadlines and the finish time, so only the order needs searching.
  prepared.sort(
    (a, b) => a.latestEndMs - b.latestEndMs || (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0),
  );

  let best: { order: number[]; starts: number[]; endMs: number } | null = null;
  const order: number[] = [];
  const starts: number[] = [];
  const used = new Array<boolean>(prepared.length).fill(false);

  // Earliest starts minimise the finish time, but in span mode an early first
  // unit followed by a wait inflates the span. Shift each earlier unit as late
  // as its successor allows (the finish stays put) before measuring the span.
  const justInTime = (finalStarts: number[]): number[] => {
    const shifted = [...finalStarts];
    for (let k = shifted.length - 2; k >= 0; k -= 1) {
      const p = prepared[order[k]];
      const latestEnd = Math.min(p.latestEndMs, shifted[k + 1] - transitionMs);
      shifted[k] = Math.max(shifted[k], latestEnd - p.elapsedMs);
    }
    return shifted;
  };

  const search = (prevEndMs: number) => {
    if (order.length === prepared.length) {
      if (best && prevEndMs >= best.endMs) return;
      let finalStarts = [...starts];
      if (settings.dailyCapMeasure === "span") {
        finalStarts = justInTime(finalStarts);
        if (prevEndMs - finalStarts[0] > capMs) return;
      }
      best = { order: [...order], starts: finalStarts, endMs: prevEndMs };
      return;
    }
    for (let i = 0; i < prepared.length; i += 1) {
      if (used[i]) continue;
      const p = prepared[i];
      const earliest = order.length === 0 ? fromMs : prevEndMs + transitionMs;
      const startMs = Math.max(+p.job.readyAt, earliest);
      const endMs = startMs + p.elapsedMs;
      if (endMs > p.latestEndMs) continue;
      if (best && endMs >= best.endMs) continue; // cannot improve
      used[i] = true;
      order.push(i);
      starts.push(startMs);
      search(endMs);
      order.pop();
      starts.pop();
      used[i] = false;
    }
  };
  search(-Infinity);

  const found = best as { order: number[]; starts: number[]; endMs: number } | null;
  if (!found)
    return reject(
      "no_feasible_order",
      settings.dailyCapMeasure === "span"
        ? "no order meets every guest deadline within the daily span cap"
        : "no order meets every guest deadline",
    );

  const schedule = found.order.map((index, position) => {
    const p = prepared[index];
    const startMs = found.starts[position];
    const endMs = startMs + p.elapsedMs;
    return {
      jobId: p.job.id,
      plannedStart: new Date(startMs),
      plannedEnd: new Date(endMs),
      elapsedMinutes: p.elapsedMs / MINUTE,
      slackMinutes: Math.floor((p.latestEndMs - endMs) / MINUTE),
    };
  });

  return {
    ok: true,
    schedule,
    workingMinutes: workingMs / MINUTE,
    spanMinutes: (found.endMs - found.starts[0]) / MINUTE,
    settings,
  };
}

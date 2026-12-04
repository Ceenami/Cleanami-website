import "server-only";

import { sql } from "drizzle-orm";
import { db, type Database } from "@/db";
import { planBuildingDay, type BuildingDayJob } from "@/lib/scheduling/building-day";
import {
  DAILY_CAP_MINUTES,
  TRANSITION_MINUTES,
  evaluateSameBuildingDay,
  jobMinutes,
  teamSizeOf,
  type DayJobFacts,
  type SameBuildingDayFacts,
} from "@/lib/scheduling/same-building-rule";

/**
 * Same-building sequential dispatch (PRD v1.2 §8.7 A7): plans one cleaner's Eastern day when it
 * holds more than one rental unit in one verified, dispatch-enabled building.
 *
 * The facts come from the database (`same_building_day_facts`), the same reader the guards use,
 * so the planner and the guards always judge the same day. The planner proposes windows; the
 * guards (and a deferred check on `cleaner_job_plans`) verify them at commit. This module never
 * decides alone that a job may be held.
 *
 * Windows are written only for days with two or more working jobs. Windows already stored for
 * other jobs are kept as they are (pinned); only the job being assigned or moved is (re)planned,
 * plus any job on that day that has no window yet.
 */

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Executor = Database | Tx;

export type PlannedWindow = { jobId: string; start: Date; end: Date };

export type SameBuildingPlan =
  /** Migration 0080 is not applied: today's rules decide. */
  | { kind: "unavailable" }
  /** No other working job that day (or the job has no time yet): today's rules decide. */
  | { kind: "not_needed" }
  | { kind: "refused"; reason: string }
  /** Windows to store, the target job first. Already stored windows are not repeated. */
  | { kind: "planned"; windows: PlannedWindow[] };

export type ProposedTimes = {
  checkInTime?: Date | null;
  checkOutTime?: Date | null;
  expectedHours?: string | number | null;
};

const MINUTE = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

let available = false;
let checkedAt = 0;
/**
 * True once migration 0080 is present (a yes is cached for good; a no for one minute). Not a
 * release switch (DEC-026): it only keeps code deployed ahead of the migration on today's rules.
 */
export async function sameBuildingReady(exec: Executor = db): Promise<boolean> {
  return migrationApplied(exec);
}
async function migrationApplied(exec: Executor): Promise<boolean> {
  if (available) return true;
  if (Date.now() - checkedAt < 60_000) return false;
  // to_regproc never raises, so this is safe inside a caller's transaction.
  const [row] = rows<{ ok: boolean }>(
    await exec.execute(sql`select to_regproc('public.same_building_day_facts') is not null as ok`),
  );
  available = !!row?.ok;
  checkedAt = Date.now();
  return available;
}

function patchFor(proposed?: ProposedTimes): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (!proposed) return patch;
  if (proposed.checkInTime !== undefined) patch.check_in_time = proposed.checkInTime?.toISOString() ?? null;
  if (proposed.checkOutTime !== undefined) patch.check_out_time = proposed.checkOutTime?.toISOString() ?? null;
  if (proposed.expectedHours !== undefined)
    patch.expected_hours = proposed.expectedHours === null ? null : String(proposed.expectedHours);
  return patch;
}

/**
 * Who a preview should treat as already gone from the target job: cleaners the caller is replacing
 * (a reassign or swap deletes them before inserting, so the guards never count them as teammates).
 */
export type Replacing = { replacing?: string[] };

/** The evaluator's facts for this cleaner, job and role, with optional proposed job times. */
export async function loadSameBuildingFacts(
  exec: Executor,
  input: { cleanerId: string; jobId: string; role?: string; proposed?: ProposedTimes } & Replacing,
): Promise<SameBuildingDayFacts | null | "unavailable"> {
  if (!(await migrationApplied(exec))) return "unavailable";
  const [row] = rows<{ f: SameBuildingDayFacts | null }>(
    await exec.execute(sql`
      select public.same_building_day_facts(
        ${input.cleanerId}::uuid,
        jsonb_populate_record(j, ${JSON.stringify(patchFor(input.proposed))}::jsonb),
        ${input.role ?? "primary"},
        false) as f
      from public.jobs j where j.id = ${input.jobId}::uuid`),
  );
  const facts = row?.f ?? null;
  // Ids can come from an admin request body: only well-formed uuids reach the array literal.
  const replacing = (input.replacing ?? []).filter((id) => UUID.test(id) && id !== input.cleanerId);
  if (facts && replacing.length) {
    // Same definition as the SQL facts (`team`), minus the cleaners being replaced.
    const [team] = rows<{ other: boolean; snapshot: unknown }>(
      await exec.execute(sql`
        select exists (
            select 1 from public.jobs_to_cleaners m
            where m.job_id = ${input.jobId}::uuid and m.cleaner_id <> ${input.cleanerId}::uuid
              and not (m.cleaner_id = any(${`{${replacing.join(",")}}`}::uuid[]))
              and m.role::text in ('primary', 'laundry_lead')) as other,
          (select addons_snapshot from public.jobs where id = ${input.jobId}::uuid) as snapshot`),
    );
    facts.target = { ...facts.target, team: teamSizeOf(team?.snapshot) > 1 || !!team?.other };
  }
  return facts;
}

const ms = (value: string | Date) => (value instanceof Date ? value.getTime() : Date.parse(value));

/**
 * Plan the cleaner's day with the target job in it. Pure apart from reading the facts; writes
 * nothing. `replanTarget` ignores a window already stored for the target (a move or a time change).
 */
export async function planSameBuildingDay(
  exec: Executor,
  input: { cleanerId: string; jobId: string; role?: string; proposed?: ProposedTimes } & Replacing,
): Promise<SameBuildingPlan> {
  const facts = await loadSameBuildingFacts(exec, input);
  if (facts === "unavailable") return { kind: "unavailable" };
  if (!facts || facts.others.length === 0) return { kind: "not_needed" };

  const target = { ...facts.target, window: null };
  const preview = evaluateSameBuildingDay({ ...facts, target });
  if (preview) return { kind: "refused", reason: preview };

  const pinned = (job: DayJobFacts) => !!job.window;
  const toPlanner = (job: DayJobFacts): BuildingDayJob =>
    pinned(job)
      ? {
          id: job.jobId,
          readyAt: new Date(ms(job.window!.start)),
          deadline: new Date(ms(job.window!.end)),
          expectedHoursPerCleaner: Math.floor((ms(job.window!.end) - ms(job.window!.start)) / MINUTE) / 60,
          teamSize: 1,
        }
      : {
          id: job.jobId,
          readyAt: new Date(ms(job.checkIn!)),
          deadline: new Date(ms(job.checkOut!)),
          expectedHoursPerCleaner: jobMinutes(job.hours) / 60,
          teamSize: 1,
        };
  const all: DayJobFacts[] = [target, ...facts.others];
  const plan = planBuildingDay({
    jobs: all.map(toPlanner),
    settings: {
      transitionBufferMinutes: TRANSITION_MINUTES,
      dailyCapMinutes: DAILY_CAP_MINUTES,
      dailyCapMeasure: "working",
      deadlineBufferMinutes: 0,
      teamElapsed: "per_cleaner_hours",
    },
  });
  if (!plan.ok) return { kind: "refused", reason: plan.reason };

  const byId = new Map(plan.schedule.map((unit) => [unit.jobId, unit]));
  const windows: PlannedWindow[] = all
    .filter((job) => !pinned(job))
    .map((job) => {
      const unit = byId.get(job.jobId)!;
      return { jobId: job.jobId, start: unit.plannedStart, end: unit.plannedEnd };
    });
  // Verify the whole day exactly as the guards will: stored windows as stored, new ones as planned.
  const planned = new Map(windows.map((w) => [w.jobId, { start: w.start, end: w.end }]));
  const withWindows = (job: DayJobFacts): DayJobFacts => ({ ...job, window: planned.get(job.jobId) ?? job.window });
  const verified = evaluateSameBuildingDay({
    ...facts,
    target: { ...facts.target, ...withWindows(target) },
    others: facts.others.map(withWindows),
  });
  if (verified) return { kind: "refused", reason: verified };
  return { kind: "planned", windows };
}

/** Store planned windows (target first). Runs inside the caller's transaction, before its jtc write. */
export async function writeSameBuildingPlan(
  tx: Tx,
  cleanerId: string,
  windows: PlannedWindow[],
  plannedBy: string,
): Promise<void> {
  for (const w of windows)
    await tx.execute(sql`
      insert into public.cleaner_job_plans (job_id, cleaner_id, planned_start, planned_end, planned_by)
      values (${w.jobId}::uuid, ${cleanerId}::uuid, ${w.start.toISOString()}::timestamptz, ${w.end.toISOString()}::timestamptz, ${plannedBy})
      on conflict (job_id, cleaner_id) do update
        set planned_start = excluded.planned_start, planned_end = excluded.planned_end,
            planned_by = excluded.planned_by, updated_at = now()`);
}

/**
 * Before a working-role row is written for (job, cleaner): plan the day and store the windows if the
 * same-building rule applies. Otherwise nothing is written and today's guards decide as before.
 */
export async function prepareSameBuildingAssignment(
  tx: Tx,
  input: { cleanerId: string; jobId: string; role: string; plannedBy: string },
): Promise<SameBuildingPlan> {
  if (input.role !== "primary" && input.role !== "laundry_lead") return { kind: "not_needed" };
  const plan = await planSameBuildingDay(tx, input);
  if (plan.kind === "planned") await writeSameBuildingPlan(tx, input.cleanerId, plan.windows, input.plannedBy);
  return plan;
}

/**
 * Before a job's times change: re-plan that job for every working cleaner whose day needs a plan,
 * with the other units pinned, and store the new windows so the guards accept the edit. Returns the
 * cleaners whose day no longer fits (the caller decides: refuse the edit, or release only this job).
 */
export async function revalidateSameBuildingJob(
  tx: Tx,
  input: { jobId: string; proposed: ProposedTimes; plannedBy: string },
): Promise<{ replanned: string[]; infeasible: Array<{ cleanerId: string; reason: string }> }> {
  const result = { replanned: [] as string[], infeasible: [] as Array<{ cleanerId: string; reason: string }> };
  if (!(await migrationApplied(tx))) return result;
  const members = rows<{ cleaner_id: string; role: string; planned: boolean }>(
    await tx.execute(sql`
      select x.cleaner_id, x.role::text as role,
        exists (select 1 from public.cleaner_job_plans p where p.job_id = x.job_id and p.cleaner_id = x.cleaner_id) as planned
      from public.jobs_to_cleaners x
      where x.job_id = ${input.jobId}::uuid and x.role::text in ('primary', 'laundry_lead')
      order by x.cleaner_id`),
  );
  for (const member of members) {
    const plan = await planSameBuildingDay(tx, {
      cleanerId: member.cleaner_id,
      jobId: input.jobId,
      role: member.role,
      proposed: input.proposed,
    });
    if (plan.kind === "planned") {
      await writeSameBuildingPlan(tx, member.cleaner_id, plan.windows, input.plannedBy);
      result.replanned.push(member.cleaner_id);
    } else if (plan.kind === "refused" && member.planned) {
      // Only a day that was planned is reported. Any other day is still judged by today's guards.
      result.infeasible.push({ cleanerId: member.cleaner_id, reason: plan.reason });
    }
  }
  return result;
}

/** Preview used by candidate filters: would the planner find a valid day for this cleaner? */
export async function sameBuildingDayFeasible(
  input: { cleanerId: string; jobId: string; role?: string } & Replacing,
  exec: Executor = db,
): Promise<boolean> {
  const plan = await planSameBuildingDay(exec, input);
  return plan.kind === "planned";
}

/**
 * `cleanerId:jobId` for the stored windows of these cleaners (empty before 0080), limited to
 * windows overlapping `range` when the caller is showing a bounded period.
 */
export async function plannedPairs(
  exec: Executor,
  cleanerIds: string[],
  range?: { from: Date; to: Date },
): Promise<Set<string>> {
  if (!cleanerIds.length || !(await migrationApplied(exec))) return new Set();
  const found = rows<{ cleaner_id: string; job_id: string }>(
    await exec.execute(sql`select cleaner_id, job_id from public.cleaner_job_plans
      where cleaner_id = any(${`{${cleanerIds.join(",")}}`}::uuid[])
        ${range ? sql`and planned_end > ${range.from.toISOString()}::timestamptz and planned_start < ${range.to.toISOString()}::timestamptz` : sql``}`),
  );
  return new Set(found.map((r) => `${r.cleaner_id}:${r.job_id}`));
}

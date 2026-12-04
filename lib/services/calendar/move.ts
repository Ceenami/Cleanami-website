import "server-only";
import { db } from "@/db";
import { jobs, jobScheduleRevisions, jobsToCleaners, properties } from "@/db/schemas";
import { eq } from "drizzle-orm";
import type { Schedule } from "@/lib/calendar/events";
import { notifyCleaner } from "@/lib/services/notifications/notify";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { errorChainText, easternWhen } from "./shared";
import { revalidateSameBuildingJob } from "@/lib/services/assignment/same-building";
import { releaseJobForSchedule } from "@/lib/services/assignment/release-for-schedule";

/**
 * Phase 3B M2, PRD §8.4.3-8.4.4 (N-B2, N-T2). Moves one not-started job to its
 * reservation's new schedule through the 0053 revision path (M2-Q2: source
 * `property_defaults`, actor `calendar:<feed>`), so every existing guard applies:
 * the revision guard (not started, no manual time change, window ≥ expected hours),
 * the term guards and the cleaner checks (availability, coverage, overlap, offers).
 *
 * Assigned cleaners are kept when the database accepts the move with them (M2-Q3:
 * today's checks are the eligibility predicate until M4). When a cleaner check
 * refuses, only this job's assignment is released (offers revoked, reason recorded
 * in assignment_runs), the move is applied, and the assignment engine re-offers it on
 * the same cron run. Any other refusal is returned so the caller opens a
 * `date_changed_issued` discrepancy; the job is never deleted or re-priced
 * (its frozen receipt is untouched: §8.4.5).
 *
 * M4 (FR-A7.6): a cleaner whose same-building day was planned is re-planned first with the new
 * times (other units kept). If the day no longer fits, only this job is released, as above.
 */
export type MoveOutcome =
  | { kind: "noop" }
  | { kind: "moved"; keptCleanerIds: string[] }
  | { kind: "released"; releasedCleanerIds: string[]; reason: string }
  | { kind: "refused"; reason: string };

const CLEANER_REFUSAL = /unavailable|no_acknowledged_coverage|schedule overlaps|reserved_offer_schedule_conflict|staffed_job_requires_arrival|same_building_day_infeasible/i;

export async function moveCalendarJob(jobId: string, target: Schedule, actor: string, now = new Date()): Promise<MoveOutcome> {
  let from: { start: Date; deadline: Date } | null = null;
  let address = "";
  let outcome: MoveOutcome;
  try {
    outcome = await db.transaction(async (tx): Promise<MoveOutcome> => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      if (!job || !["unassigned", "assigned"].includes(job.status ?? "")) return { kind: "refused", reason: "The clean has started, finished or was canceled" };
      if (!job.checkInTime || !job.checkOutTime) return { kind: "refused", reason: "The clean has no schedule" };
      if (+job.checkInTime === +target.start && +job.checkOutTime === +target.deadline) return { kind: "noop" };
      if (+target.start <= +now || +job.checkInTime <= +now) return { kind: "refused", reason: "The clean or its new time is not in the future" };
      from = { start: job.checkInTime, deadline: job.checkOutTime };
      if (job.propertyId) address = (await tx.select({ address: properties.address }).from(properties).where(eq(properties.id, job.propertyId)))[0]?.address ?? "";
      const assignments = await tx.select({ cleanerId: jobsToCleaners.cleanerId, role: jobsToCleaners.role })
        .from(jobsToCleaners).where(eq(jobsToCleaners.jobId, jobId));
      const revise = (w: Pick<typeof tx, "insert">) => w.insert(jobScheduleRevisions).values({
        jobId, source: "property_defaults", beforeStart: job.checkInTime!, beforeDeadline: job.checkOutTime!,
        plannedStart: target.start, plannedDeadline: target.deadline, actor,
      });
      try {
        await tx.transaction(async (sp) => {
          const sameBuilding = await revalidateSameBuildingJob(sp, {
            jobId, proposed: { checkInTime: target.start, checkOutTime: target.deadline }, plannedBy: actor,
          });
          if (sameBuilding.infeasible.length)
            throw new Error(`same_building_day_infeasible: ${sameBuilding.infeasible.map((i) => i.reason).join(", ")}`);
          await revise(sp);
        });
        return { kind: "moved", keptCleanerIds: [...new Set(assignments.map((a) => a.cleanerId))] };
      } catch (error) {
        const reason = errorChainText(error);
        if (!assignments.length || !CLEANER_REFUSAL.test(reason)) return { kind: "refused", reason };
        const short = (CLEANER_REFUSAL.exec(reason)?.[0] ?? "cleaner_ineligible").toLowerCase();
        try {
          await tx.transaction(async (sp) => {
            await releaseJobForSchedule(sp, {
              jobId, status: job.status, assignments, actor, offerReason: "calendar_reschedule",
              runReason: "calendar_reschedule_ineligible", source: "calendar", short,
              context: { from: { start: job.checkInTime, deadline: job.checkOutTime }, to: target },
            });
            await revise(sp);
          });
        } catch (retry) {
          return { kind: "refused", reason: errorChainText(retry) };
        }
        return { kind: "released", releasedCleanerIds: [...new Set(assignments.map((a) => a.cleanerId))], reason: short };
      }
    });
  } catch (error) {
    // Includes deferred team guards that only fire at commit.
    return { kind: "refused", reason: errorChainText(error) };
  }
  if (from && (outcome.kind === "moved" || outcome.kind === "released")) await notifyMove(jobId, address, from, target, outcome);
  return outcome;
}

/** Best-effort, after commit: a messaging outage never undoes a schedule change. */
async function notifyMove(jobId: string, address: string, from: { start: Date }, to: Schedule, outcome: MoveOutcome) {
  const change = `${easternWhen(from.start)} → ${easternWhen(to.start)} Eastern (finish by ${easternWhen(to.deadline)})`;
  try {
    if (outcome.kind === "moved")
      for (const cleanerId of outcome.keptCleanerIds)
        await notifyCleaner({ cleanerId, type: "assignment", jobId, title: "Booking time updated",
          message: `The guest's booking changed. Your clean at ${address} moved: ${change}. You are still assigned.` });
    if (outcome.kind === "released") {
      for (const cleanerId of outcome.releasedCleanerIds)
        await notifyCleaner({ cleanerId, type: "assignment", jobId, title: "Removed from a moved clean",
          message: `The guest's booking changed and the clean at ${address} moved (${change}). It no longer fits your schedule, so you were released from it. No action is needed.` });
      await notifyAdmins({ type: "assignment", jobId, url: `/admin/job-oversight/${jobId}`,
        title: "Calendar move released a cleaner",
        message: `${address}: ${change}. The assigned cleaner was no longer eligible (${outcome.reason}); the job is being re-offered.` });
    }
  } catch {
    console.warn("[calendar move] notification unavailable", { jobId });
  }
}

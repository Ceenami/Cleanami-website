import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { fromZonedTime } from "date-fns-tz";
import { db } from "@/db";
import { jobs, jobScheduleRevisions, jobsToCleaners, properties } from "@/db/schemas";
import { getAdminAuth } from "@/lib/admin-auth";
import { getExecutionContract } from "@/lib/services/job-execution-contract";
import { revalidateSameBuildingJob } from "@/lib/services/assignment/same-building";
import { releaseJobForSchedule } from "@/lib/services/assignment/release-for-schedule";
import { errorChainText, easternWhen } from "@/lib/services/calendar/shared";
import { notifyCleaner } from "@/lib/services/notifications/notify";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { jobMinutes } from "@/lib/scheduling/same-building-rule";

/**
 * "Change start time" (PRD FR-A7.8; replaces "Extend Deadline", which moved the start too).
 *
 * Body: `{ newStart: "YYYY-MM-DDTHH:mm" }`, Eastern wall time. The finish-by time never changes.
 * - The start must be in the future, and the time from it to the finish-by must cover the clean's
 *   expected hours (none recorded = 4 h, as everywhere else); the clean must not have started.
 * - Not issued: the start is updated directly (the database records it as a manual change).
 * - Issued: the reviewed schedule-revision path (0053) applies it, then a manual revision records
 *   that an admin set it, so property default times never overwrite it. That path refuses an
 *   issued clean whose time was already changed by hand, a non-rental clean, or a window shorter
 *   than the expected hours.
 * - Same-building days are re-planned first (FR-A7.6). If the cleaner's day no longer fits, only
 *   this job is released and re-offered; the cleaner and admins are told.
 */
const WALL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/** Refusals from the schedule guards: shown to the admin as a conflict, not a server error. */
const GUARD_REFUSAL =
  /same_building_\w+|schedule overlaps|physical_overlap|offer_schedule_conflict|reserved_offer_schedule_conflict|staffed_job_requires_arrival|no_acknowledged_coverage/i;
/** The availability guard raises exactly `unavailable` (lower case; not a pooler "Service Unavailable"). */
const CLEANER_UNAVAILABLE = /(?:^|\W)unavailable(?:$|\W)/;
const hoursText = (minutes: number) =>
  `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;

type Outcome =
  | { kind: "error"; status: number; error: string }
  | { kind: "noop" }
  | {
      kind: "changed";
      from: Date;
      deadline: Date;
      address: string;
      kept: string[];
      released: { cleanerIds: string[]; reason: string } | null;
    };

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { newStart?: unknown } | null;
  const wall = typeof body?.newStart === "string" ? body.newStart : "";
  if (!WALL_TIME.test(wall))
    return NextResponse.json({ error: "Enter the new start as a date and time (Eastern)." }, { status: 400 });
  const newStart = fromZonedTime(`${wall}:00`, "America/New_York");
  if (!Number.isFinite(+newStart))
    return NextResponse.json({ error: "That start time is not valid." }, { status: 400 });

  let issued: boolean;
  try {
    issued = !!(await getExecutionContract(id));
  } catch (error) {
    console.error("[change start time] issued terms unreadable", { jobId: id, error: errorChainText(error) });
    return NextResponse.json({ error: "This clean's issued terms need review before its time can change." }, { status: 409 });
  }
  const actor = `admin:${auth.actorId ?? auth.userId ?? "unknown"}`;

  let outcome: Outcome;
  try {
    outcome = await db.transaction(async (tx): Promise<Outcome> => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for("update");
      if (!job) return { kind: "error", status: 404, error: "Job not found" };
      if (!["unassigned", "assigned"].includes(job.status ?? ""))
        return { kind: "error", status: 409, error: "The clean has started, finished or was canceled." };
      if (!job.checkInTime || !job.checkOutTime)
        return { kind: "error", status: 409, error: "The clean has no schedule to change." };
      if (+newStart >= +job.checkOutTime)
        return {
          kind: "error",
          status: 400,
          error: `The start must be before the finish-by time (${easternWhen(job.checkOutTime)} Eastern).`,
        };
      if (+newStart <= Date.now()) return { kind: "error", status: 400, error: "The new start must be in the future." };
      const minutes = jobMinutes(job.expectedHours);
      if (+newStart + minutes * 60_000 > +job.checkOutTime)
        return {
          kind: "error",
          status: 400,
          error: `From the new start to the finish-by (${easternWhen(job.checkOutTime)} Eastern) must be at least the clean's expected time (${hoursText(minutes)}).`,
        };
      if (+newStart === +job.checkInTime) return { kind: "noop" };

      const address = job.propertyId
        ? ((await tx.select({ address: properties.address }).from(properties).where(eq(properties.id, job.propertyId)))[0]
            ?.address ?? "")
        : "";
      const assignments = await tx
        .select({ cleanerId: jobsToCleaners.cleanerId, role: jobsToCleaners.role })
        .from(jobsToCleaners)
        .where(eq(jobsToCleaners.jobId, id));

      const sameBuilding = await revalidateSameBuildingJob(tx, {
        jobId: id,
        proposed: { checkInTime: newStart },
        plannedBy: actor,
      });
      let released: { cleanerIds: string[]; reason: string } | null = null;
      if (sameBuilding.infeasible.length) {
        const short = `same_building_day_infeasible: ${sameBuilding.infeasible.map((i) => i.reason).join(", ")}`;
        await releaseJobForSchedule(tx, {
          jobId: id,
          status: job.status,
          assignments,
          actor,
          offerReason: "admin_start_change",
          runReason: "admin_start_change_ineligible",
          source: "admin_start_change",
          short,
          context: {
            from: { start: job.checkInTime, deadline: job.checkOutTime },
            to: { start: newStart, deadline: job.checkOutTime },
          },
        });
        released = { cleanerIds: [...new Set(assignments.map((a) => a.cleanerId))], reason: short };
      }

      if (issued) {
        const revision = {
          jobId: id,
          beforeStart: job.checkInTime,
          beforeDeadline: job.checkOutTime,
          plannedStart: newStart,
          plannedDeadline: job.checkOutTime,
          actor,
        };
        await tx.insert(jobScheduleRevisions).values({ ...revision, source: "property_defaults" });
        await tx.insert(jobScheduleRevisions).values({ ...revision, source: "manual" });
      } else {
        await tx.update(jobs).set({ checkInTime: newStart, updatedAt: new Date() }).where(eq(jobs.id, id));
      }
      return {
        kind: "changed",
        from: job.checkInTime,
        deadline: job.checkOutTime,
        address,
        kept: released ? [] : [...new Set(assignments.map((a) => a.cleanerId))],
        released,
      };
    });
  } catch (error) {
    const reason = errorChainText(error);
    if (/not eligible for property-time updates/i.test(reason))
      return NextResponse.json(
        {
          error:
            "This issued clean cannot be moved here: its time was already changed by hand once, it is not a rental clean, or the new window is shorter than its expected hours.",
        },
        { status: 409 },
      );
    const refusal = GUARD_REFUSAL.exec(reason)?.[0] ?? (CLEANER_UNAVAILABLE.test(reason) ? "unavailable" : undefined);
    if (refusal)
      return NextResponse.json(
        { error: `The schedule rules refused this change (${refusal.toLowerCase()}). Nothing was changed.` },
        { status: 409 },
      );
    console.error("[change start time] not saved", { jobId: id, error: reason });
    return NextResponse.json({ error: "The change was not saved. Reload and try again." }, { status: 500 });
  }

  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  if (outcome.kind === "noop") return NextResponse.json({ success: true, changed: false });

  // Best-effort, after commit: a messaging outage never undoes the change.
  const change = `${easternWhen(outcome.from)} → ${easternWhen(newStart)} Eastern (finish by ${easternWhen(outcome.deadline)})`;
  try {
    for (const cleanerId of outcome.kept)
      await notifyCleaner({
        cleanerId,
        type: "assignment",
        jobId: id,
        title: "Start time changed",
        message: `An admin changed the start of your clean at ${outcome.address}: ${change}. You are still assigned.`,
      });
    if (outcome.released) {
      for (const cleanerId of outcome.released.cleanerIds)
        await notifyCleaner({
          cleanerId,
          type: "assignment",
          jobId: id,
          title: "Removed from a moved clean",
          message: `An admin changed the start of the clean at ${outcome.address} (${change}). It no longer fits your day, so you were released from it. No action is needed.`,
        });
      await notifyAdmins({
        type: "assignment",
        jobId: id,
        url: `/admin/job-oversight/${id}`,
        title: "Start time change released a cleaner",
        message: `${outcome.address}: ${change}. The assigned cleaner's same-building day no longer fits (${outcome.released.reason}); the job is being re-offered.`,
      });
    }
  } catch {
    console.warn("[change start time] notification unavailable", { jobId: id });
  }

  return NextResponse.json({
    success: true,
    changed: true,
    releasedCleanerIds: outcome.released?.cleanerIds ?? [],
  });
}

import "server-only";

import { db } from "@/db";
import {
  jobs,
  jobsToCleaners,
  properties,
  cleaners,
  swapRequests,
  payouts,
} from "@/db/schemas";
import { and, eq, gte, lte, ne, inArray, asc, desc, sql } from "drizzle-orm";
import { getCleanerJobWindowEnd } from "@/lib/cleaner/planning-window";
import { CLEANER_HOURLY_RATE } from "@/lib/pricing/staffing-logic";
import { computeCleanerPay } from "@/lib/pricing/cleaner-pay";
import { getJobDisplay } from "@/lib/constants/service-type";
import type { ResidentialPurpose } from "@/lib/constants/residential-purpose";
import { fromZonedTime } from "date-fns-tz";
import { easternToday } from "@/lib/cleaner/availability-deadline";
import { sameBuildingReady } from "@/lib/services/assignment/same-building";

/** Mirrors HOURS_BEFORE_JOB in `lib/queries/cleaner-swap.ts`. */
const SWAP_CUTOFF_HOURS = 24;

export type CleanerJobRole =
  "primary" | "backup" | "teamLeader" | "laundryLead";

export type CleanerJobTeammate = {
  name: string;
};

export type CleanerJobSummary = {
  jobId: string;
  status: string | null;
  assignmentRole: string;
  serviceLabel: string;
  displayStatus: "assigned" | "urgent" | "in-progress" | "completed" | "filled";
  payoutAmount: number | null;
  payoutStatus: "pending" | "released" | "held" | null;
  propertyAddress: string | null;
  arrivalWindow: string | null;
  mustFinishBefore: string | null;
  scheduledAt: string | null;
  canRequestSwap: boolean;
  /** Why a swap cannot be requested — shown next to the disabled option. */
  swapBlockedReason: string | null;
  /** Set while this cleaner has an open swap nobody has accepted yet. */
  pendingSwapRequestId: string | null;
  expectedPay: number;
  role: CleanerJobRole;
  urgentBonus: boolean;
  teammates: CleanerJobTeammate[];
  /**
   * 0041 — drives the Residential / Turnover badge on the job card.
   *
   * The badge is all this list gets. Entry method, access details and parking
   * stay on the DETAIL view only: the list is every job a cleaner can
   * see, and shipping a door code per card would put a set of credentials on a
   * screen that exists to be scrolled past.
   */
  serviceType: string;
  cleaningLevel: "standard" | "deep" | null;
  purpose?: ResidentialPurpose;
  /**
   * 0045 — an admin's manual "this one is a reclean" override. Null on every
   * ordinary job. Carried on the LIST as well as the detail: without it the
   * shared label resolver quietly falls back to the service type here, which
   * reads as the label working on some screens and not others.
   */
  jobLabel: string | null;
  /** True when the property allows pets — the card shows the item 7 note. */
  petsAllowed: boolean;
  /**
   * 3B M4 (FR-A8.2), additive: the unit's building label, and on a day with more than one working
   * job its order (1-based) and planned window. Null otherwise; older clients ignore them.
   */
  buildingLabel?: string | null;
  sequence?: number | null;
  plannedStart?: string | null;
  plannedEnd?: string | null;
};

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

function mapRole(role: string, isTeamLeader: boolean): CleanerJobRole {
  if (role === "laundry_lead") return "laundryLead";
  if (role === "backup") return "backup";
  if (role === "primary") return isTeamLeader ? "teamLeader" : "primary";
  return "primary";
}

function calculateExpectedPay(
  expectedHours: string | null,
  role: string,
  urgentBonus: boolean | null,
  laundryLoads?: number | null,
  residentialRateCents?: number | null,
  residentialPricing?: unknown,
  assignmentTerms?: unknown,
  payOverrideCents: number | null = null,
): number {
  if (role === "backup") return 0;
  const hours = parseFloat(expectedHours || "0");
  if (residentialRateCents !== undefined) {
    return computeCleanerPay({
      residentialPricing,
      assignmentTerms,
      expectedHours: hours,
      hourlyRateCents: residentialRateCents,
      role,
      urgentBonus,
      laundryLoads,
      payOverrideCents: null,
    }).total;
  }
  // 3B M3: a frozen pay override replaces base pay (same function as the payout).
  if (payOverrideCents != null)
    return computeCleanerPay({ expectedHours: hours, hourlyRateCents: null, role, urgentBonus, laundryLoads, payOverrideCents }).total;
  let pay = hours * CLEANER_HOURLY_RATE;

  if (urgentBonus) {
    pay += 10;
  }

  if (role === "laundry_lead" && laundryLoads) {
    pay += laundryLoads * 5;
  }

  return Math.round(pay * 100) / 100;
}

function formatDateTime(date: Date | null): string | null {
  if (!date) return null;

  return date.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "America/New_York",
  });
}

export async function getCleanerUpcomingJobs(
  cleanerId: string,
  options?: { history?: boolean },
): Promise<CleanerJobSummary[]> {
  const today = fromZonedTime(`${easternToday()}T00:00:00`, "America/New_York");
  const windowEnd = getCleanerJobWindowEnd();

  const assignments = await db
    .select({
      jobId: jobs.id,
      status: jobs.status,
      checkInTime: jobs.checkInTime,
      checkOutTime: jobs.checkOutTime,
      expectedHours: jobs.expectedHours,
      addonsSnapshot: jobs.addonsSnapshot,
      propertyAddress: properties.address,
      buildingLabel: properties.buildingLabel,
      serviceType: jobs.serviceType,
      jobLabel: jobs.jobLabel,
      petsAllowed: properties.petsAllowed,
      role: jobsToCleaners.role,
      isTeamLeader: jobsToCleaners.isTeamLeader,
      urgentBonus: jobsToCleaners.urgentBonus,
      hourlyRateCents: cleaners.hourlyRateCents,
      frozenHourlyRateCents: jobsToCleaners.frozenHourlyRateCents,
      frozenPayOverrideCents: jobsToCleaners.frozenPayOverrideCents,
      residentialPayTerms: jobsToCleaners.residentialPayTerms,
    })
    .from(jobsToCleaners)
    .innerJoin(jobs, eq(jobsToCleaners.jobId, jobs.id))
    .leftJoin(properties, eq(jobs.propertyId, properties.id))
    .leftJoin(cleaners, eq(jobsToCleaners.cleanerId, cleaners.id))
    .where(
      and(
        eq(jobsToCleaners.cleanerId, cleanerId),
        gte(
          jobs.checkInTime,
          options?.history
            ? new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000)
            : today,
        ),
        lte(jobs.checkInTime, windowEnd),
        ne(jobs.status, "canceled"),
      ),
    )
    .orderBy(asc(jobs.checkInTime));

  if (assignments.length === 0) {
    return [];
  }

  const jobIds = assignments.map((a) => a.jobId);

  const allAssignments = await db
    .select({
      jobId: jobsToCleaners.jobId,
      cleanerId: jobsToCleaners.cleanerId,
      fullName: cleaners.fullName,
    })
    .from(jobsToCleaners)
    .innerJoin(cleaners, eq(jobsToCleaners.cleanerId, cleaners.id))
    .where(inArray(jobsToCleaners.jobId, jobIds));

  const teammatesByJob = new Map<string, CleanerJobTeammate[]>();
  for (const row of allAssignments) {
    if (row.cleanerId === cleanerId) continue;
    const list = teammatesByJob.get(row.jobId) ?? [];
    list.push({ name: row.fullName });
    teammatesByJob.set(row.jobId, list);
  }

  // A swap the cleaner has already opened is otherwise invisible to them: the
  // "submitted" message vanishes on the next page load and the button comes
  // back looking untouched.
  const pendingSwaps = await db
    .select({ id: swapRequests.id, jobId: swapRequests.jobId })
    .from(swapRequests)
    .where(
      and(
        inArray(swapRequests.jobId, jobIds),
        eq(swapRequests.originalCleanerId, cleanerId),
        eq(swapRequests.status, "pending"),
      ),
    );

  const pendingSwapByJob = new Map(pendingSwaps.map((s) => [s.jobId, s.id]));
  const ownPayouts = await db
    .select({
      jobId: payouts.jobId,
      amount: payouts.amount,
      status: payouts.status,
    })
    .from(payouts)
    .where(
      and(eq(payouts.cleanerId, cleanerId), inArray(payouts.jobId, jobIds)),
    );
  const payoutByJob = new Map(ownPayouts.map((p) => [p.jobId, p]));

  // 3B M4: planned windows (when 0080 is applied) and the order of each multi-job working day.
  const planRows = (await sameBuildingReady())
    ? rows<{ job_id: string; planned_start: string; planned_end: string }>(
        await db.execute(sql`select job_id, planned_start::text, planned_end::text from public.cleaner_job_plans
          where cleaner_id = ${cleanerId}::uuid and job_id = any(${`{${jobIds.join(",")}}`}::uuid[])`),
      )
    : [];
  const planByJob = new Map(planRows.map((p) => [p.job_id, p]));
  const sequenceByJob = new Map<string, number>();
  const byDay = new Map<string, typeof assignments>();
  for (const a of assignments) {
    if (!["primary", "laundry_lead"].includes(a.role) || !a.checkInTime) continue;
    const day = a.checkInTime.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    byDay.set(day, [...(byDay.get(day) ?? []), a]);
  }
  for (const day of byDay.values()) {
    if (day.length < 2) continue;
    const startOf = (a: (typeof assignments)[number]) =>
      planByJob.has(a.jobId) ? Date.parse(planByJob.get(a.jobId)!.planned_start) : a.checkInTime!.getTime();
    [...day]
      .sort((a, b) => startOf(a) - startOf(b) || (a.jobId < b.jobId ? -1 : 1))
      .forEach((a, i) => sequenceByJob.set(a.jobId, i + 1));
  }

  return assignments.map((assignment) => {
    const checkInTime = assignment.checkInTime;
    const isOutsideCutoff = checkInTime
      ? checkInTime.getTime() - Date.now() > SWAP_CUTOFF_HOURS * 60 * 60 * 1000
      : false;
    const pendingSwapRequestId = pendingSwapByJob.get(assignment.jobId) ?? null;
    const canRequestSwap = isOutsideCutoff && !pendingSwapRequestId;

    let swapBlockedReason: string | null = null;
    if (pendingSwapRequestId) {
      swapBlockedReason = "Swap already open";
    } else if (!checkInTime) {
      swapBlockedReason = "No start time scheduled yet";
    } else if (!isOutsideCutoff) {
      swapBlockedReason = `Starts in under ${SWAP_CUTOFF_HOURS} hours`;
    }

    return {
      jobId: assignment.jobId,
      status: assignment.status,
      assignmentRole: assignment.role,
      serviceLabel: getJobDisplay({
        serviceType: assignment.serviceType,
        jobLabel: assignment.jobLabel,
        cleaningLevel: assignment.addonsSnapshot?.cleaningLevel,
        addonsSnapshot: assignment.addonsSnapshot,
      }).label,
      displayStatus: [
        "completed_pending_evidence",
        "awaiting_capture",
        "completed",
      ].includes(assignment.status ?? "")
        ? "completed"
        : assignment.role === "backup"
          ? "filled"
          : assignment.status === "in-progress"
            ? "in-progress"
            : assignment.urgentBonus
              ? "urgent"
              : "assigned",
      payoutAmount: payoutByJob.has(assignment.jobId)
        ? Number(payoutByJob.get(assignment.jobId)!.amount)
        : null,
      payoutStatus: payoutByJob.get(assignment.jobId)?.status ?? null,
      propertyAddress: assignment.propertyAddress,
      serviceType: assignment.serviceType ?? "vacation_rental_subscription",
      jobLabel: assignment.jobLabel ?? null,
      cleaningLevel: assignment.addonsSnapshot?.cleaningLevel ?? null,
      purpose: assignment.addonsSnapshot?.residentialPricing?.input?.purpose,
      petsAllowed: assignment.petsAllowed ?? false,
      arrivalWindow: formatDateTime(checkInTime),
      mustFinishBefore: formatDateTime(assignment.checkOutTime),
      scheduledAt: checkInTime?.toISOString() ?? null,
      canRequestSwap,
      swapBlockedReason,
      pendingSwapRequestId,
      expectedPay: calculateExpectedPay(
        assignment.expectedHours,
        assignment.role,
        assignment.urgentBonus,
        assignment.addonsSnapshot?.laundryLoads,
        assignment.serviceType === "residential_one_time"
          ? (assignment.frozenHourlyRateCents ?? assignment.hourlyRateCents)
          : undefined,
        assignment.addonsSnapshot?.residentialPricing,
        assignment.residentialPayTerms,
        assignment.frozenPayOverrideCents ?? null,
      ),
      role: mapRole(assignment.role, assignment.isTeamLeader),
      urgentBonus: assignment.urgentBonus ?? false,
      teammates: teammatesByJob.get(assignment.jobId) ?? [],
      buildingLabel: assignment.buildingLabel ?? null,
      sequence: sequenceByJob.get(assignment.jobId) ?? null,
      plannedStart: planByJob.has(assignment.jobId)
        ? new Date(planByJob.get(assignment.jobId)!.planned_start).toISOString()
        : null,
      plannedEnd: planByJob.has(assignment.jobId)
        ? new Date(planByJob.get(assignment.jobId)!.planned_end).toISOString()
        : null,
    };
  });
}

/** How far back the dispute job picker looks. */
const DISPUTE_JOB_WINDOW_DAYS = 60;

export type CleanerDisputeJobOption = {
  jobId: string;
  propertyAddress: string | null;
  scheduledAt: string | null;
};

/**
 * The jobs a cleaner may attach to a support request: their OWN assignments
 * only, from the last 60 days onwards.
 *
 * Deliberately not `getCleanerUpcomingJobs`. That one is future-only
 * (`checkInTime >= today`) and a pay dispute is almost always about a job
 * already worked, so it returns precisely the wrong set here. It also computes
 * pay, teammates and swap eligibility, none of which a picker needs.
 *
 * There is no upper bound, because the three dispute types point in different
 * directions: `pay` is about a job already done, while `job_assignment` is
 * usually about one still to come. A window that stopped at today would make
 * that second kind unattachable.
 *
 * Cancelled jobs are included on purpose — "I was not paid for the job you
 * cancelled" is a pay dispute, and hiding the job would hide the complaint.
 */
export async function getCleanerRecentJobsForDispute(
  cleanerId: string,
): Promise<CleanerDisputeJobOption[]> {
  const since = new Date(
    Date.now() - DISPUTE_JOB_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );

  const rows = await db
    .select({
      jobId: jobs.id,
      propertyAddress: properties.address,
      checkInTime: jobs.checkInTime,
    })
    .from(jobsToCleaners)
    .innerJoin(jobs, eq(jobsToCleaners.jobId, jobs.id))
    .leftJoin(properties, eq(jobs.propertyId, properties.id))
    .where(
      and(
        eq(jobsToCleaners.cleanerId, cleanerId),
        gte(jobs.checkInTime, since),
      ),
    )
    .orderBy(desc(jobs.checkInTime))
    .limit(50);

  return rows.map((r) => ({
    jobId: r.jobId,
    propertyAddress: r.propertyAddress,
    scheduledAt: r.checkInTime ? r.checkInTime.toISOString() : null,
  }));
}

/**
 * Was this cleaner actually assigned to this job? The submit route uses it to
 * decide whether to keep a client-supplied `job_id` or drop it — never trust
 * the id the form sends.
 */
export async function isJobAssignedToCleaner(
  cleanerId: string,
  jobId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ jobId: jobsToCleaners.jobId })
    .from(jobsToCleaners)
    .where(
      and(
        eq(jobsToCleaners.jobId, jobId),
        eq(jobsToCleaners.cleanerId, cleanerId),
      ),
    )
    .limit(1);

  return Boolean(row);
}

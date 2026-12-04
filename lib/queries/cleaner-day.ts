import "server-only";

import { and, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import { fromZonedTime } from "date-fns-tz";
import { db } from "@/db";
import { jobs, jobsToCleaners, payouts, properties } from "@/db/schemas";
import { getCleanerJobDetail } from "@/lib/queries/cleaner-job-detail";
import { jobMinutes } from "@/lib/scheduling/same-building-rule";
import { sameBuildingReady } from "@/lib/services/assignment/same-building";

/**
 * Cleaner day view (PRD §8.8 A8, FR-A8.1): one Eastern day of the cleaner's WORKING jobs, grouped
 * by building, in planned order. Assignment-scoped: everything is read for this cleaner only.
 *
 * Per job, the access details, the pay and the status come from `getCleanerJobDetail`, the same
 * reader (and the same rules) as the job detail page, so the day view can never show more than the
 * detail. Pay per job: the recorded payout amount once one exists (what the cleaner is paid, also
 * for legacy payouts without a receipt), else the detail's frozen-terms pay. Each job keeps its own
 * payout (FR-A8.3); the daily total is the sum and is labelled an estimate until every job has one.
 */
export type CleanerDayUnit = {
  jobId: string;
  sequence: number;
  unitLabel: string | null;
  address: string | null;
  status: string;
  plannedStart: string | null;
  plannedEnd: string | null;
  /** Earliest start: the previous guest's checkout. */
  readyAt: string | null;
  /** Finish-by: the next guest's arrival. */
  deadline: string | null;
  expectedMinutes: number;
  tasks: { laundry: string | null; laundryLoads: number; hotTub: boolean; drainDue: boolean };
  access: { entryMethod: string | null; entryInstructions: string | null; parking: string | null };
  customerNotes: string | null;
  pay: number;
  payout: { amount: number; status: string | null } | null;
};

export type CleanerDayView = {
  date: string;
  buildings: Array<{ label: string; units: CleanerDayUnit[] }>;
  total: { amount: number; estimated: boolean };
  payoutRows: number;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

export function isDayParam(value: string | null | undefined): value is string {
  if (!value || !DATE.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === value;
}

export async function getCleanerDayView(cleanerId: string, date: string): Promise<CleanerDayView> {
  if (!isDayParam(date)) throw new Error("Invalid date");
  const start = fromZonedTime(`${date}T00:00:00`, "America/New_York");
  const next = new Date(`${date}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const end = fromZonedTime(`${next.toISOString().slice(0, 10)}T00:00:00`, "America/New_York");

  const working = await db
    .select({
      jobId: jobs.id,
      checkInTime: jobs.checkInTime,
      checkOutTime: jobs.checkOutTime,
      expectedHours: jobs.expectedHours,
      addonsSnapshot: jobs.addonsSnapshot,
      buildingLabel: properties.buildingLabel,
      unitLabel: properties.unitLabel,
      address: properties.address,
    })
    .from(jobsToCleaners)
    .innerJoin(jobs, eq(jobs.id, jobsToCleaners.jobId))
    .leftJoin(properties, eq(properties.id, jobs.propertyId))
    .where(
      and(
        eq(jobsToCleaners.cleanerId, cleanerId),
        inArray(jobsToCleaners.role, ["primary", "laundry_lead"]),
        ne(jobs.status, "canceled"),
        gte(jobs.checkInTime, start),
        lt(jobs.checkInTime, end),
      ),
    );
  if (!working.length) return { date, buildings: [], total: { amount: 0, estimated: false }, payoutRows: 0 };

  const ids = working.map((w) => w.jobId);
  const plans = (await sameBuildingReady())
    ? rows<{ job_id: string; planned_start: string; planned_end: string }>(
        await db.execute(sql`select job_id, planned_start::text, planned_end::text from public.cleaner_job_plans
          where cleaner_id = ${cleanerId}::uuid and job_id = any(${`{${ids.join(",")}}`}::uuid[])`),
      )
    : [];
  const planByJob = new Map(plans.map((p) => [p.job_id, p]));
  const ownPayouts = await db
    .select({ jobId: payouts.jobId, amount: payouts.amount, status: payouts.status })
    .from(payouts)
    .where(and(eq(payouts.cleanerId, cleanerId), inArray(payouts.jobId, ids)));
  // A job can hold more than one payout row (e.g. an adjustment): the unit shows their sum.
  const payoutByJob = new Map<string, { amount: number; status: string | null }>();
  for (const p of ownPayouts) {
    if (!p.jobId) continue;
    const prev = payoutByJob.get(p.jobId);
    payoutByJob.set(p.jobId, {
      amount: Math.round(((prev?.amount ?? 0) + Number(p.amount)) * 100) / 100,
      status: p.status ?? prev?.status ?? null,
    });
  }

  const startOf = (w: (typeof working)[number]) =>
    planByJob.has(w.jobId) ? Date.parse(planByJob.get(w.jobId)!.planned_start) : (w.checkInTime?.getTime() ?? 0);
  working.sort((a, b) => startOf(a) - startOf(b) || (a.jobId < b.jobId ? -1 : 1));

  const buildings: CleanerDayView["buildings"] = [];
  let total = 0;
  let estimated = false;
  let sequence = 0;
  for (const w of working) {
    // Sequential on purpose (one detail read per unit; no parallel DB queries).
    const detail = await getCleanerJobDetail(cleanerId, w.jobId);
    if (!detail) continue;
    const plan = planByJob.get(w.jobId);
    const payout = payoutByJob.get(w.jobId);
    const pay = payout ? payout.amount : detail.payBreakdown.total;
    total += pay;
    if (!payout) estimated = true;
    const label = w.buildingLabel?.trim() || w.address || "Unit";
    let group = buildings.find((b) => b.label === label);
    if (!group) buildings.push((group = { label, units: [] }));
    const snapshot = w.addonsSnapshot;
    group.units.push({
      jobId: w.jobId,
      sequence: (sequence += 1),
      unitLabel: w.unitLabel ?? null,
      address: w.address ?? null,
      status: detail.status,
      plannedStart: plan ? new Date(plan.planned_start).toISOString() : null,
      plannedEnd: plan ? new Date(plan.planned_end).toISOString() : null,
      readyAt: w.checkInTime?.toISOString() ?? null,
      deadline: w.checkOutTime?.toISOString() ?? null,
      expectedMinutes: jobMinutes(w.expectedHours),
      tasks: {
        laundry: snapshot?.laundryType && snapshot.laundryType !== "none" ? snapshot.laundryType : null,
        laundryLoads: snapshot?.laundryLoads ?? 0,
        hotTub: !!snapshot?.hotTubServiceLevel && snapshot.hotTubServiceLevel !== "none",
        drainDue: snapshot?.hotTubServiceLevel === "deep_clean",
      },
      access: {
        entryMethod: detail.entryMethodLabel,
        entryInstructions: detail.entryInstructions,
        parking: detail.parkingInstructions,
      },
      customerNotes: detail.customerNotes,
      pay,
      payout: payout ?? null,
    });
  }
  return {
    date,
    buildings,
    total: { amount: Math.round(total * 100) / 100, estimated },
    payoutRows: ownPayouts.length,
  };
}

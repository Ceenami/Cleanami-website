import "server-only";
import { db } from "@/db";
import { calendarJobLinks, jobs, type DiscrepancyCandidate } from "@/db/schemas";
import { eq, sql } from "drizzle-orm";
import { rows } from "@/lib/services/assignment/priority-transitions";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { notifyCleaner } from "@/lib/services/notifications/notify";
import { sendCalendarReviewEmail } from "@/lib/services/email.service";
import { cancelJobAsAdmin, cancelJobForCustomer } from "@/lib/services/customer-cancellation.service";
import { jobFinance } from "@/lib/services/payment/rental-finance.service";
import { isLateFinancialCancellation } from "@/lib/subscriptions/rental-finance-policy";
import { readRentalCharge } from "@/lib/pricing/rental-charge";
import { writeAdminAudit, lockRequest, priorRequest } from "@/lib/services/portfolio/audit";
import { CalendarError, easternWhen, unitName } from "./shared";
import { moveCalendarJob } from "./move";
import type { Schedule } from "@/lib/calendar/events";

/**
 * Phase 3B M2, PRD §8.5 (N-B3, N-B4, N-T3, D01.5a-c). A discrepancy holds one job
 * under review: pre-authorize, automatic cancellation and calendar sync leave it
 * alone (FR-A5.3) until the customer keeps it, an admin removes it through the
 * existing cancellation policy, or an admin re-matches it to a new event.
 */
export type DiscrepancyKind = "missing_from_new_feed" | "ambiguous_match" | "missing_assigned" | "date_changed_issued";
type Writer = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
const UNRESOLVED = sql.raw(`('open','keep_requested','remove_requested')`);

const REASON: Record<DiscrepancyKind, string> = {
  missing_from_new_feed: "not found in the replacement calendar",
  ambiguous_match: "more than one booking in the new calendar could match",
  missing_assigned: "the booking is no longer in your calendar",
  date_changed_issued: "the booking's dates changed and the clean could not be moved automatically",
};

/** Opens one discrepancy for a job; returns null when one is already unresolved. */
export async function openDiscrepancy(writer: Writer, input: {
  propertyId: string; jobId: string; kind: DiscrepancyKind; oldSnapshot: Record<string, unknown>;
  candidates?: DiscrepancyCandidate[]; feedChangeId?: string | null;
}): Promise<string | null> {
  const [row] = rows<{ id: string }>(await writer.execute(sql`
    insert into calendar_discrepancies (property_id, job_id, kind, old_snapshot, candidates, feed_change_id)
    values (${input.propertyId}::uuid, ${input.jobId}::uuid, ${input.kind}, ${JSON.stringify(input.oldSnapshot)}::jsonb,
      ${JSON.stringify(input.candidates ?? [])}::jsonb, ${input.feedChangeId ?? null}::uuid)
    on conflict (job_id) where state in ('open','keep_requested','remove_requested') do nothing
    returning id`));
  return row?.id ?? null;
}

/** Jobs of a property currently held for review. */
export async function unresolvedByJob(propertyId: string) {
  const list = rows<{ id: string; job_id: string; kind: DiscrepancyKind; state: string; candidates: DiscrepancyCandidate[] }>(await db.execute(sql`
    select id, job_id, kind, state, candidates from calendar_discrepancies where property_id=${propertyId}::uuid and state in ${UNRESOLVED}`));
  return new Map(list.map((d) => [d.job_id, d]));
}

/** A reservation that came back to a healthy feed ends its "missing" review (no money effect). */
export async function resolveReturned(discrepancyId: string) {
  await db.execute(sql`update calendar_discrepancies set state='resolved_rematched', resolved_at=now(), resolved_by='calendar-sync',
    resolution_reason='The booking is back in the calendar' where id=${discrepancyId}::uuid and state='open'
    and kind in ('missing_assigned','missing_from_new_feed')`);
}

type PendingRow = { id: string; kind: DiscrepancyKind; job_id: string; check_in_time: string; customer_id: string;
  customer_email: string | null; customer_name: string | null; address: string; unit_label: string | null };

/**
 * FR-A5.4: admin bell + email, the customer's email listing units and dates, and an
 * "under review" notice to each assigned or offered cleaner. Rows are claimed first
 * (notified_at), so a retry or a concurrent run never sends twice; delivery is
 * best-effort and never undoes the review.
 */
export async function notifyPendingDiscrepancies(propertyId?: string) {
  const claimed = rows<PendingRow>(await db.execute(sql`
    with c as (update calendar_discrepancies set notified_at=now()
      where notified_at is null and state in ${UNRESOLVED} ${propertyId ? sql`and property_id=${propertyId}::uuid` : sql``}
      returning id, kind, job_id, property_id)
    select c.id, c.kind, c.job_id, j.check_in_time, p.customer_id, cu.email customer_email, cu.name customer_name, p.address, p.unit_label
    from c join jobs j on j.id=c.job_id join properties p on p.id=c.property_id join customers cu on cu.id=p.customer_id`));
  const byCustomer = new Map<string, PendingRow[]>();
  for (const d of claimed) {
    const unit = unitName({ address: d.address, unitLabel: d.unit_label });
    try {
      await notifyAdmins({ type: "assignment", jobId: d.job_id, email: true, url: "/admin/job-oversight",
        eventIdentity: `calendar-discrepancy:${d.id}`,
        title: "Calendar Discrepancy — Review Required",
        message: `${unit}, ${easternWhen(d.check_in_time)} Eastern: ${REASON[d.kind]}. The clean stays scheduled and will not be charged or canceled automatically.` });
      for (const cleanerId of await jobCleaners(d.job_id))
        await notifyCleaner({ cleanerId, type: "assignment", jobId: d.job_id, title: "Clean under review",
          message: `The booking for your clean at ${d.address} on ${easternWhen(d.check_in_time)} is being reviewed. It stays on your schedule until it is confirmed; we will tell you if it changes.` });
    } catch {
      console.warn("[calendar discrepancy] notice unavailable", { id: d.id });
    }
    byCustomer.set(d.customer_id, [...(byCustomer.get(d.customer_id) ?? []), d]);
  }
  for (const list of byCustomer.values()) {
    const first = list[0];
    if (!first.customer_email) continue;
    try {
      await sendCalendarReviewEmail({ to: first.customer_email, name: first.customer_name ?? undefined,
        items: list.map((d) => ({ unit: unitName({ address: d.address, unitLabel: d.unit_label }), when: `${easternWhen(d.check_in_time)} Eastern`, reason: REASON[d.kind] })) });
    } catch {
      console.warn("[calendar discrepancy] customer email unavailable");
    }
  }
  return claimed.length;
}

/** Cleaners assigned to, or holding a live offer for, a job. */
async function jobCleaners(jobId: string): Promise<string[]> {
  const list = rows<{ cleaner_id: string }>(await db.execute(sql`
    select cleaner_id from jobs_to_cleaners where job_id=${jobId}::uuid
    union select cleaner_id from assignment_offers where job_id=${jobId}::uuid and state in ('pending','accepted')`));
  return list.map((r) => r.cleaner_id);
}

/** M2-Q6: one admin alert at T-72 h and one at T-24 h while a clean is still under review. */
export async function alertUpcomingDiscrepancies(now = new Date()) {
  let sent = 0;
  for (const [hours, column] of [[72, "alerted_72h_at"], [24, "alerted_24h_at"]] as const) {
    const due = rows<{ id: string; job_id: string; check_in_time: string; address: string; unit_label: string | null }>(await db.execute(sql`
      with c as (update calendar_discrepancies d set ${sql.raw(column)}=${now.toISOString()}::timestamptz
        from jobs j where j.id=d.job_id and d.state in ${UNRESOLVED} and d.${sql.raw(column)} is null
          and j.check_in_time > ${now.toISOString()}::timestamptz
          and j.check_in_time <= ${now.toISOString()}::timestamptz + make_interval(hours => ${hours})
        returning d.id, d.job_id, d.property_id, j.check_in_time)
      select c.id, c.job_id, c.check_in_time, p.address, p.unit_label from c join properties p on p.id=c.property_id`));
    for (const d of due) {
      sent++;
      await notifyAdmins({ type: "assignment", jobId: d.job_id, email: true, url: "/admin/job-oversight",
        eventIdentity: `calendar-discrepancy:${d.id}:${hours}h`,
        title: `Unresolved calendar review — clean in under ${hours} hours`,
        message: `${unitName({ address: d.address, unitLabel: d.unit_label })}, ${easternWhen(d.check_in_time)} Eastern is still under calendar review. Keep, remove or re-match it before the clean.` });
    }
  }
  return sent;
}

export type DiscrepancyView = {
  id: string; kind: DiscrepancyKind; state: string; reason: string; createdAt: string; requestedAt: string | null;
  resolvedAt: string | null; resolutionReason: string | null; jobId: string; jobStatus: string;
  checkInTime: string; checkOutTime: string; oldSnapshot: Record<string, unknown>; candidates: DiscrepancyCandidate[];
  propertyId: string; unit: string; buildingLabel: string | null; pinned: boolean; customerName?: string;
};

/** Admin: every property. Customer: only their own (RP-11); no other customer's names. */
export async function listDiscrepancies(scope: { customerId: string } | { admin: true }): Promise<DiscrepancyView[]> {
  const customerId = "customerId" in scope ? scope.customerId : null;
  const list = rows<Record<string, unknown>>(await db.execute(sql`
    select d.id, d.kind, d.state, d.created_at, d.requested_at, d.resolved_at, d.resolution_reason, d.old_snapshot, d.candidates,
      j.id job_id, j.status::text job_status, j.check_in_time, j.check_out_time,
      p.id property_id, p.address, p.unit_label, p.building_label, c.name customer_name, (l.pinned_at is not null) pinned
    from calendar_discrepancies d join jobs j on j.id=d.job_id join properties p on p.id=d.property_id
    join customers c on c.id=p.customer_id left join calendar_job_links l on l.job_id=j.id
    where (${customerId}::uuid is null or p.customer_id=${customerId}::uuid)
      and (d.state in ${UNRESOLVED} or d.resolved_at > now() - interval '14 days')
    order by (d.state like 'resolved%'), j.check_in_time limit 200`));
  return list.map((r) => ({
    id: String(r.id), kind: r.kind as DiscrepancyKind, state: String(r.state), reason: REASON[r.kind as DiscrepancyKind],
    createdAt: String(r.created_at), requestedAt: r.requested_at ? String(r.requested_at) : null,
    resolvedAt: r.resolved_at ? String(r.resolved_at) : null, resolutionReason: (r.resolution_reason as string) ?? null,
    jobId: String(r.job_id), jobStatus: String(r.job_status), checkInTime: String(r.check_in_time), checkOutTime: String(r.check_out_time),
    // Customers see the old dates only; internal reasons and guard text stay with admins.
    oldSnapshot: customerId ? pickDates(r.old_snapshot) : r.old_snapshot as Record<string, unknown>,
    candidates: (r.candidates as DiscrepancyCandidate[]) ?? [],
    propertyId: String(r.property_id), unit: unitName({ address: String(r.address), unitLabel: r.unit_label as string | null }),
    buildingLabel: (r.building_label as string) ?? null, pinned: !!r.pinned,
    ...(customerId ? {} : { customerName: String(r.customer_name) }),
  }));
}

function pickDates(snapshot: unknown): Record<string, unknown> {
  const s = (snapshot ?? {}) as Record<string, unknown>;
  return { checkInTime: s.checkInTime ?? null, checkOutTime: s.checkOutTime ?? null };
}

type Actor = { kind: "customer"; customerId: string } | { kind: "admin"; actorId: string };
const actorName = (a: Actor) => (a.kind === "admin" ? a.actorId : `customer:${a.customerId}`);

type Locked = { id: string; job_id: string; property_id: string; state: string; kind: DiscrepancyKind; customer_id: string; requested_by: string | null };
async function lockDiscrepancy(tx: Writer, id: string, actor: Actor): Promise<Locked> {
  const [d] = rows<Locked>(await tx.execute(sql`select d.id, d.job_id, d.property_id, d.state, d.kind, d.requested_by, p.customer_id
    from calendar_discrepancies d join properties p on p.id=d.property_id where d.id=${id}::uuid for update of d`));
  // A customer sees "not found" for another customer's row, never its existence.
  if (!d || (actor.kind === "customer" && d.customer_id !== actor.customerId)) throw new CalendarError("Review not found.", 404);
  return d;
}

/**
 * FR-A5.5 Keep: the clean stays on its date, is pinned against later syncs, and the
 * review is resolved. No money effect; an admin can unpin.
 */
export async function keepDiscrepancy(id: string, actor: Actor, requestId: string) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return { state: "resolved_kept", replay: true };
    const d = await lockDiscrepancy(tx, id, actor);
    if (d.state.startsWith("resolved")) throw new CalendarError("This review is already resolved.");
    const who = actorName(actor);
    await tx.update(calendarJobLinks).set({ pinnedAt: new Date(), pinnedBy: who, updatedAt: new Date() }).where(eq(calendarJobLinks.jobId, d.job_id));
    await tx.execute(sql`update calendar_discrepancies set state='resolved_kept', requested_by=coalesce(requested_by, ${who}),
      requested_at=coalesce(requested_at, now()), resolved_by=${who}, resolved_at=now(), resolution_reason='Kept on its original date'
      where id=${id}::uuid`);
    await writeAdminAudit(tx, { actor: who, entity: "calendar_discrepancy", entityId: id, action: "keep",
      before: { state: d.state }, after: { state: "resolved_kept", pinnedJob: d.job_id }, requestId });
    return { state: "resolved_kept", replay: false };
  });
}

/**
 * What removing the clean would cost under the existing policy, shown before the
 * customer confirms (FR-A5.5). Read-only: no finance row is created here.
 */
export async function removalTerms(id: string, actor: Actor) {
  const d = await db.transaction((tx) => lockDiscrepancy(tx, id, actor));
  const [job] = await db.select().from(jobs).where(eq(jobs.id, d.job_id));
  if (!job?.checkInTime) throw new CalendarError("The clean has no schedule.");
  const source = actor.kind === "customer" ? "customer" : "admin";
  const f = await jobFinance(job.id);
  const financial = !!f || rows(await db.execute(sql`select 1 from rental_finance_contracts c where c.subscription_id=${job.subscriptionId}::uuid`)).length > 0;
  const working = rows(await db.execute(sql`select 1 from jobs_to_cleaners where job_id=${job.id}::uuid and role in ('primary','laundry_lead')`)).length > 0;
  const lead = +job.checkInTime - Date.now();
  const late = source === "customer" && lead > 0 && (financial ? isLateFinancialCancellation(job.checkInTime, new Date()) : working && lead < 86_400_000);
  const charge = f?.quote ?? (() => { try { return readRentalCharge(job.rentalCharge); } catch { return null; } })();
  const feeCents = late ? charge?.chargeAmountCents ?? null : 0;
  return { late, feeCents, message: late
    ? `This clean is less than 24 hours away, so the existing late-cancellation policy applies${feeCents != null ? `: $${(feeCents / 100).toFixed(2)}` : ""}.`
    : "No cancellation fee applies." };
}

/** FR-A5.5 Remove (customer): asks CleanNami to cancel; an admin confirms. */
export async function requestRemoval(id: string, actor: Actor, requestId: string) {
  const result = await db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return { replay: true };
    const d = await lockDiscrepancy(tx, id, actor);
    if (!["open", "keep_requested"].includes(d.state)) throw new CalendarError("This review cannot be changed now.");
    const who = actorName(actor);
    await tx.execute(sql`update calendar_discrepancies set state='remove_requested', requested_by=${who}, requested_at=now() where id=${id}::uuid`);
    await writeAdminAudit(tx, { actor: who, entity: "calendar_discrepancy", entityId: id, action: "request_remove",
      before: { state: d.state }, after: { state: "remove_requested" }, requestId });
    return { replay: false, jobId: d.job_id };
  });
  if (!result.replay && "jobId" in result)
    await notifyAdmins({ type: "assignment", jobId: result.jobId!, url: "/admin/job-oversight",
      eventIdentity: `calendar-discrepancy:${id}:remove-requested`,
      title: "Customer asked to remove a clean under calendar review",
      message: "Confirm the removal in the Calendar review panel; the existing cancellation policy applies." });
  return { state: "remove_requested" };
}

/**
 * Admin confirms a removal: the existing cancellation path applies its normal policy
 * (a customer-requested removal is a customer cancellation), then every assigned or
 * offered cleaner is told (FR-A5.5 v1.1; the existing path notifies only the customer).
 */
export async function confirmRemoval(id: string, adminId: string, reason: string, requestId: string) {
  const d = await db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    const prior = await priorRequest(tx, requestId);
    const row = await lockDiscrepancy(tx, id, { kind: "admin", actorId: adminId });
    return { ...row, replay: !!prior };
  });
  if (d.replay || d.state === "resolved_removed") return { state: "resolved_removed", replay: true };
  if (d.state.startsWith("resolved")) throw new CalendarError("This review is already resolved.");
  const cleaners = await jobCleaners(d.job_id);
  const [job] = await db.select({ checkInTime: jobs.checkInTime, propertyId: jobs.propertyId }).from(jobs).where(eq(jobs.id, d.job_id));
  const byCustomer = d.state === "remove_requested" && d.requested_by?.startsWith("customer:");
  // Existing policy, unchanged: the same entry points the customer and admin cancel buttons use.
  if (byCustomer) await cancelJobForCustomer(d.job_id, d.customer_id);
  else await cancelJobAsAdmin(d.job_id);
  await db.transaction(async (tx) => {
    await tx.execute(sql`update calendar_discrepancies set state='resolved_removed', resolved_by=${adminId}, resolved_at=now(),
      resolution_reason=${reason} where id=${id}::uuid and state in ${UNRESOLVED}`);
    await writeAdminAudit(tx, { actor: adminId, entity: "calendar_discrepancy", entityId: id, action: "remove",
      before: { state: d.state }, after: { state: "resolved_removed" }, reason, requestId });
  });
  const when = job?.checkInTime ? easternWhen(job.checkInTime) : "its scheduled time";
  for (const cleanerId of cleaners)
    await notifyCleaner({ cleanerId, type: "assignment", jobId: d.job_id, title: "Clean canceled",
      message: `The clean on ${when} was canceled after a calendar review. It is no longer on your schedule.` }).catch(() => {});
  return { state: "resolved_removed", replay: false };
}

/** Admin re-matches the job to one event of the active feed; the job moves in place. */
export async function rematchDiscrepancy(id: string, adminId: string, input: { key: string; target: Schedule; feedId: string }, reason: string, requestId: string) {
  const d = await db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return null;
    return lockDiscrepancy(tx, id, { kind: "admin", actorId: adminId });
  });
  if (!d) return { state: "resolved_rematched", replay: true };
  if (d.state.startsWith("resolved")) throw new CalendarError("This review is already resolved.");
  const moved = await moveCalendarJob(d.job_id, input.target, `admin:${adminId}`);
  if (moved.kind === "refused") throw new CalendarError(`The clean could not be moved to that booking: ${moved.reason}`);
  await db.transaction(async (tx) => {
    await tx.update(calendarJobLinks).set({ rawKey: input.key, feedId: input.feedId, updatedAt: new Date() }).where(eq(calendarJobLinks.jobId, d.job_id));
    await tx.execute(sql`update calendar_discrepancies set state='resolved_rematched', resolved_by=${adminId}, resolved_at=now(),
      resolution_reason=${reason} where id=${id}::uuid and state in ${UNRESOLVED}`);
    await writeAdminAudit(tx, { actor: adminId, entity: "calendar_discrepancy", entityId: id, action: "rematch",
      before: { state: d.state }, after: { state: "resolved_rematched", key: input.key, move: moved.kind }, reason, requestId });
  });
  return { state: "resolved_rematched", replay: false, move: moved.kind };
}

/** Admin declines a removal request: back to open review. */
export async function reopenDiscrepancy(id: string, adminId: string, reason: string, requestId: string) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return { state: "open", replay: true };
    const d = await lockDiscrepancy(tx, id, { kind: "admin", actorId: adminId });
    if (!["keep_requested", "remove_requested"].includes(d.state)) throw new CalendarError("Only a pending request can be reopened.");
    await tx.execute(sql`update calendar_discrepancies set state='open' where id=${id}::uuid`);
    await writeAdminAudit(tx, { actor: adminId, entity: "calendar_discrepancy", entityId: id, action: "reopen",
      before: { state: d.state }, after: { state: "open" }, reason, requestId });
    return { state: "open", replay: false };
  });
}

/** FR-A5.6: unpin is an audited admin action; the next sync treats the job normally. */
export async function unpinJob(jobId: string, adminId: string, reason: string, requestId: string) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return { replay: true };
    const [link] = await tx.select().from(calendarJobLinks).where(eq(calendarJobLinks.jobId, jobId)).for("update");
    if (!link?.pinnedAt) throw new CalendarError("This clean is not pinned.");
    await tx.update(calendarJobLinks).set({ pinnedAt: null, pinnedBy: null, updatedAt: new Date() }).where(eq(calendarJobLinks.jobId, jobId));
    await writeAdminAudit(tx, { actor: adminId, entity: "calendar_job", entityId: jobId, action: "unpin",
      before: { pinnedAt: link.pinnedAt, pinnedBy: link.pinnedBy }, after: { pinnedAt: null }, reason, requestId });
    return { replay: false };
  });
}

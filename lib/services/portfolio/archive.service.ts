import "server-only";
import { db } from "@/db";
import { jobs, properties, subscriptions } from "@/db/schemas";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { cancelJobAsAdmin } from "@/lib/services/customer-cancellation.service";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { rows } from "@/lib/services/payment/rental-credit";
import { PortfolioError, writeAdminAudit } from "./audit";

/**
 * FR-A2.13 archive (N-Q09 "Stop future imports/assignment on the archived unit,
 * resolve pending jobs through the existing cancellation policy, and retain all
 * history … flag [unused credit] for admin disposition … Never auto-forfeit or
 * auto-transfer it."; N-A5 "future-job review").
 *
 * 1. Status first, in its own short transaction: from then on the DB guard
 *    refuses new jobs and calendar sync skips the unit (PM-11, PM-13).
 * 2. Future jobs with no cleaner, no offer and no payment are canceled one by one
 *    through `cancelJobAsAdmin` (existing money, notices and history rules).
 * 3. Every other future job is returned for an admin decision, never canceled here.
 * 4. The subscription ends (status only) once nothing is left to review; running
 *    archive again after the review finishes it.
 * 5. An entitlement with an unused balance is held (`property_archived`) and the
 *    admins get a task. Nothing is deleted (PM-16).
 */
const OPEN_JOB = ["unassigned", "assigned"] as const;

export async function archiveUnit(propertyId: string, actor: string, reason: string, requestId: string) {
  if (reason.trim().length < 5) throw new PortfolioError("Give a reason for archiving.", 400);
  // Step 1.
  const first = await db.transaction(async (tx) => {
    const [unit] = await tx.select().from(properties).where(eq(properties.id, propertyId)).for("update");
    if (!unit) throw new PortfolioError("Unit not found.", 404);
    if (unit.setupStatus === "archived") return { alreadyArchived: true, customerId: unit.customerId };
    if (unit.setupStatus !== "ready" && unit.setupStatus !== "active")
      throw new PortfolioError("Delete a draft unit instead; it has no history to keep.", 409);
    const now = new Date();
    await tx.update(properties).set({ setupStatus: "archived", archivedAt: now, archivedBy: actor, archivedReason: reason.trim(), updatedAt: now })
      .where(eq(properties.id, propertyId));
    await writeAdminAudit(tx, { actor, entity: "property", entityId: propertyId, action: "archive_unit", reason: reason.trim(), requestId,
      before: { setupStatus: unit.setupStatus }, after: { setupStatus: "archived" } });
    return { alreadyArchived: false, customerId: unit.customerId };
  });

  // Step 2/3. Each cancellation is its own transaction in the existing order
  // (job, then property FOR SHARE); the property lock above is already released.
  const future = await db.select({ id: jobs.id, status: jobs.status, paymentIntentId: jobs.paymentIntentId, paymentStatus: jobs.paymentStatus,
    checkInTime: jobs.checkInTime }).from(jobs)
    .where(and(eq(jobs.propertyId, propertyId), inArray(jobs.status, [...OPEN_JOB]), gt(jobs.checkInTime, new Date())));
  const canceled: string[] = [];
  const review: { jobId: string; checkInTime: string | null; why: string }[] = [];
  for (const job of future) {
    const [load] = rows<{ cleaners: number; offers: number }>(await db.execute(sql`select
      (select count(*)::int from jobs_to_cleaners where job_id=${job.id}::uuid) cleaners,
      (select count(*)::int from assignment_offers where job_id=${job.id}::uuid and state in ('pending','accepted')) offers`));
    const why = job.status !== "unassigned" || load.cleaners ? "a cleaner is assigned"
      : load.offers ? "a cleaner has an open offer"
      : job.paymentIntentId || job.paymentStatus ? "a payment exists" : null;
    if (why) { review.push({ jobId: job.id, checkInTime: job.checkInTime?.toISOString() ?? null, why }); continue; }
    try {
      await cancelJobAsAdmin(job.id);
      canceled.push(job.id);
    } catch (error) {
      review.push({ jobId: job.id, checkInTime: job.checkInTime?.toISOString() ?? null, why: `cancellation needs review: ${error instanceof Error ? error.message : "error"}` });
    }
  }

  // Step 4.
  let subscriptionEnded = false;
  if (!review.length) {
    const ended = await db.update(subscriptions).set({ status: "canceled", updatedAt: new Date() })
      .where(and(eq(subscriptions.propertyId, propertyId), sql`${subscriptions.status}::text in ('active','paused','pending')`))
      .returning({ id: subscriptions.id });
    subscriptionEnded = ended.length > 0;
    for (const s of ended) await writeAdminAudit(db, { actor, entity: "property", entityId: propertyId, action: "end_subscription_on_archive",
      reason: reason.trim(), requestId: `${requestId}:end:${s.id}`, before: { subscriptionId: s.id }, after: { status: "canceled" } });
  }

  // Step 5.
  const held = rows<{ id: string }>(await db.execute(sql`update prepaid_entitlements e set state='held', hold_reason='property_archived'
    where e.property_id=${propertyId}::uuid and e.state='active'
      and coalesce((select sum(cents) from prepaid_entries where entitlement_id=e.id),0) > 0
    returning e.id`));
  if (held.length) {
    for (const e of held) await writeAdminAudit(db, { actor, entity: "property", entityId: propertyId, action: "hold_credit_on_archive",
      reason: reason.trim(), requestId: `${requestId}:hold:${e.id}`, before: { entitlementId: e.id, state: "active" }, after: { state: "held", holdReason: "property_archived" } });
    await notifyAdmins({ type: "booking_alert", title: "Unused prepayment held: unit archived",
      message: "An archived unit still has unused first-clean prepayment. Decide whether to refund it; it is never forfeited or moved automatically.",
      url: `/admin/properties/${propertyId}`, eventIdentity: `archive-credit:${propertyId}` });
  }

  return { alreadyArchived: first.alreadyArchived, canceledJobIds: canceled, reviewJobs: review, subscriptionEnded, heldEntitlementIds: held.map((e) => e.id) };
}

import "server-only";
import { db } from "@/db";
import { customers } from "@/db/schemas";
import { eq, sql } from "drizzle-orm";
import { inviteCustomerToPortalAfterPayment } from "@/lib/services/auth/customer-account.service";
import { lockRequest, PortfolioError, priorRequest, writeAdminAudit } from "./audit";

/**
 * Phase 3B M1 accounts (PRD FR-A2.1-A2.3; N-A2, S23 §01).
 * draft  — created by an admin, no login, no jobs (DB guard), no charges;
 * invited — login link sent (portal access on), sees prepared units read-only;
 * active — first activation or first paid booking;
 * suspended — status value only in M1 (M1-Q1): no behaviour is attached yet.
 */
export type AccountStatus = (typeof customers.$inferSelect)["accountStatus"];

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

/** FR-A2.1. No payment, property or booking. Email collision never creates a
 * second row (M1-Q2): the existing account is returned for the admin to open. */
export async function createDraftCustomer(
  input: { name: string; email: string; phone?: string | null },
  actor: string,
  requestId: string,
) {
  const email = normalizeEmail(input.email);
  const name = input.name.trim();
  if (!name || !email.includes("@")) throw new PortfolioError("Enter a name and a valid email.", 400);
  return db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    const prior = await priorRequest(tx, requestId);
    if (prior) {
      if (prior.entity !== "customer" || prior.action !== "create_draft") throw new PortfolioError("This request ID was used for something else.", 409);
      return { customerId: prior.entityId, created: false as const };
    }
    const [existing] = await tx.select({ id: customers.id, accountStatus: customers.accountStatus })
      .from(customers).where(sql`lower(${customers.email}) = ${email}`);
    if (existing) {
      throw Object.assign(new PortfolioError("A customer with this email already exists. Open that account instead.", 409), { existingCustomerId: existing.id });
    }
    const [created] = await tx.insert(customers).values({
      name, email, phone: input.phone?.trim() || null, accountStatus: "draft", portalAccessEnabled: false,
    }).returning({ id: customers.id });
    await writeAdminAudit(tx, { actor, entity: "customer", entityId: created.id, action: "create_draft", requestId,
      before: null, after: { name, email, accountStatus: "draft" } });
    return { customerId: created.id, created: true as const };
  });
}

/** FR-A2.2. draft → invited, or resend while invited. Status and audit commit
 * first; the email is sent after, and `emailSent` tells the admin whether to resend. */
export async function inviteCustomer(customerId: string, actor: string, requestId: string) {
  const outcome = await db.transaction(async (tx) => {
    const prior = await priorRequest(tx, requestId);
    if (prior) {
      if (prior.entity !== "customer" || prior.entityId !== customerId || !["invite", "resend_invite"].includes(prior.action))
        throw new PortfolioError("This request ID was used for something else.", 409);
      return { replay: true as const };
    }
    const [customer] = await tx.select().from(customers).where(eq(customers.id, customerId)).for("update");
    if (!customer) throw new PortfolioError("Customer not found.", 404);
    if (customer.accountStatus !== "draft" && customer.accountStatus !== "invited")
      throw new PortfolioError(`This account is ${customer.accountStatus}; it already has portal access.`, 409);
    const action = customer.accountStatus === "draft" ? "invite" : "resend_invite";
    const now = new Date();
    await tx.update(customers).set({ accountStatus: "invited", invitedAt: now, invitedBy: actor, portalAccessEnabled: true, updatedAt: now })
      .where(eq(customers.id, customerId));
    await writeAdminAudit(tx, { actor, entity: "customer", entityId: customerId, action, requestId,
      before: { accountStatus: customer.accountStatus, portalAccessEnabled: customer.portalAccessEnabled },
      after: { accountStatus: "invited", portalAccessEnabled: true } });
    return { replay: false as const, action, email: customer.email, name: customer.name };
  });
  if (outcome.replay) return { action: "replay" as const, emailSent: null };
  // Reuses the existing find-or-create login + magic link (no password sent).
  const sent = await inviteCustomerToPortalAfterPayment({ email: outcome.email, name: outcome.name });
  return { action: outcome.action, emailSent: sent.success ? sent.emailSent : false, error: sent.success ? undefined : sent.error };
}

/**
 * FR-A2.3: draft/invited → active on the first activation or paid booking.
 * Suspended and already-active accounts are left exactly as they are.
 * Call inside the activating transaction.
 */
export async function markAccountActive(writer: Parameters<Parameters<typeof db.transaction>[0]>[0], customerId: string, actor: string, reason: string) {
  const [before] = await writer.select({ accountStatus: customers.accountStatus }).from(customers).where(eq(customers.id, customerId)).for("update");
  if (!before || (before.accountStatus !== "draft" && before.accountStatus !== "invited")) return false;
  const now = new Date();
  await writer.update(customers).set({ accountStatus: "active", activatedAt: now, portalAccessEnabled: true, updatedAt: now })
    .where(eq(customers.id, customerId));
  await writeAdminAudit(writer, { actor, entity: "customer", entityId: customerId, action: "activate", reason,
    before: { accountStatus: before.accountStatus }, after: { accountStatus: "active" } });
  return true;
}

/** Upsert fragment for the public checkout paths: a draft/invited account that
 * books and pays becomes active; any other status is preserved. */
export const activateOnPaidBooking = {
  accountStatus: sql`case when ${customers.accountStatus} in ('draft','invited') then 'active' else ${customers.accountStatus} end`,
  activatedAt: sql`case when ${customers.accountStatus} in ('draft','invited') then now() else ${customers.activatedAt} end`,
};

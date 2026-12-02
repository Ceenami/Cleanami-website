import "server-only";
import { db } from "@/db";
import { customers, properties, subscriptions } from "@/db/schemas";
import { and, eq, sql } from "drizzle-orm";
import type { SignupFormData } from "@/lib/validations/bookng-modal";
import { getStripe } from "@/lib/stripe/get-stripe";
import { createPaymentIntentForSignup } from "@/lib/services/create-payment-intent.service";
import { completeOnboardingForPayment } from "@/lib/services/complete-onboarding.service";
import { newRentalFinancePolicy, SAVED_CARD_POLICY } from "@/lib/services/payment/rental-finance-settings";
import { rows, json } from "@/lib/services/payment/rental-credit";
import { thirtyDayMinimum } from "@/lib/subscriptions/minimum";
import { rentalReactivationEndDate } from "@/lib/subscriptions/rental-finance-policy";
import { toEasternDateString } from "@/lib/time/eastern";
import { ICalService } from "@/lib/services/iCal/ical.service";
import { readinessOf } from "./units.service";
import { markAccountActive } from "./accounts.service";
import { PortfolioError, priorRequest, writeAdminAudit } from "./audit";
import { loadPriceOverrides } from "@/lib/services/pricing/rental-price.service";

/**
 * Phase 3B M1 activation (PRD FR-A2.9/FR-A2.10; D01.3a-c, N-A2, N-A5, S23 §01).
 *
 * First rental unit of an account: the existing 3A checkout, with the form built
 * from the stored unit (never from the client), so price, scope, consent,
 * frozen-attempt recovery and payment verification are the public path's own.
 *
 * Later units: no charge. Saved-card contract (0077) whose explicit term lives in
 * `reactivation_terms` — the existing no-payment term record that the term reader,
 * the 30-day minimum reader, the expiry worker and the DB trigger already honour.
 * Start = activation day; first clean by the M0a gate (owner 2 Dec, Q-C7).
 */
type Kind = "first" | "later";

async function ownedUnit(customerId: string, propertyId: string) {
  const [unit] = await db.select().from(properties).where(and(eq(properties.id, propertyId), eq(properties.customerId, customerId)));
  if (!unit) throw new PortfolioError("Unit not found.", 404);
  if (unit.serviceType !== "vacation_rental_subscription") throw new PortfolioError("Only rental units are activated here.", 409);
  // Eligible: an admin-prepared `ready` unit, or a portal-added `active` rental
  // (created as today, so its one-off cleans keep working) that never had a
  // subscription — the "No Subscription Started" case (N-A5). A unit whose
  // subscription ended restarts through the existing admin reactivation path.
  if (unit.setupStatus !== "ready" && unit.setupStatus !== "active") throw new PortfolioError("Finish this unit's details before activating it.", 409);
  const readiness = readinessOf(unit);
  if (!readiness.ready) throw new PortfolioError(`This unit is missing ${readiness.missing.join(", ")}.`, 409);
  const [previous] = await db.select({ id: subscriptions.id, status: subscriptions.status }).from(subscriptions).where(eq(subscriptions.propertyId, propertyId)).limit(1);
  if (previous) throw new PortfolioError(["active", "paused", "pending"].includes(String(previous.status)) ? "This unit is already active." : "This unit had a subscription before. CleanNami will restart it with you.", 409);
  return unit;
}

async function account(customerId: string) {
  const [c] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!c) throw new PortfolioError("Account not found.", 404);
  if (c.skipPayment) throw new PortfolioError("This account has a billing exception. CleanNami will activate its units with you.", 409);
  if (c.accountStatus === "suspended" || c.accountStatus === "draft") throw new PortfolioError("This account cannot activate units right now.", 403);
  return c;
}

/** Which activation applies. Legacy accounts (a paid rental before prepaid
 * credit, no entitlement) go to admin review: see M1-Q8. */
export async function activationKind(customerId: string): Promise<Kind> {
  const [funded] = rows<{ id: string }>(await db.execute(sql`select id from prepaid_entitlements where customer_id=${customerId}::uuid limit 1`));
  if (funded) return "later";
  const [legacy] = rows<{ id: string }>(await db.execute(sql`select s.id from subscriptions s join properties p on p.id=s.property_id
    where s.customer_id=${customerId}::uuid and s.first_clean_payment_id is not null and p.service_type='vacation_rental_subscription' limit 1`));
  if (legacy) throw new PortfolioError("Your first rental was set up before prepaid credit. CleanNami will activate new units with you.", 409);
  return "first";
}

/** The exact form the public checkout would have collected, from stored data only. */
async function unitActivationForm(customerId: string, propertyId: string, subscriptionMonths: number): Promise<SignupFormData> {
  if (!Number.isInteger(subscriptionMonths) || subscriptionMonths < 1 || subscriptionMonths > 6) throw new PortfolioError("Choose a term of 1 to 6 months.", 400);
  const c = await account(customerId);
  const u = await ownedUnit(customerId, propertyId);
  if (!c.phone || c.phone.replace(/\D/g, "").length < 10) throw new PortfolioError("Add a phone number to your account before activating.", 409);
  return {
    name: c.name, email: c.email, emailConfirm: c.email, phoneNumber: c.phone, address: u.address, isAddressInServiceArea: true,
    sqft: u.sqFt!, bedrooms: u.bedCount!, bathrooms: Number(u.bathCount), laundryService: u.laundryType!,
    laundryLoads: u.laundryLoads ?? undefined, petsAllowed: u.petsAllowed, hasHotTub: u.hasHotTub, hotTubService: u.hotTubServiceLevel,
    hotTubDrain: u.hotTubDrain, hotTubDrainCadence: u.hotTubDrainCadence ?? undefined, subscriptionMonths,
    defaultCheckInTime: u.defaultCheckInTime!, defaultCheckOutTime: u.defaultCheckOutTime!, iCalUrl: u.iCalUrl!,
    serviceType: "vacation_rental_subscription", useDefaultChecklist: true,
  };
}

/** FR-A2.9 step 1: frozen checkout for the unit (client then records consent via
 * /api/payment/accept-rental-terms and confirms with Stripe Elements). */
export async function startFirstActivation(customerId: string, propertyId: string, subscriptionMonths: number) {
  if (await activationKind(customerId) !== "first") throw new PortfolioError("Your account is already funded; activate this unit without a payment.", 409);
  if (!newRentalFinancePolicy()) throw new PortfolioError("Unit activation is not available yet. Contact CleanNami.", 503);
  const form = await unitActivationForm(customerId, propertyId, subscriptionMonths);
  // 3B M3 (M3-Q9): the first-clean checkout prices the public engine. A unit with
  // an agreed price is activated by the office so the customer is never shown one
  // number and charged another. Accepted checkouts keep their terms (completion).
  if ((await loadPriceOverrides(propertyId, null)).length)
    throw new PortfolioError("This unit has an agreed price. CleanNami will activate it with you.", 409);
  const result = await createPaymentIntentForSignup(form);
  if (result.error || !result.clientSecret) throw new PortfolioError(result.error ?? "Could not start payment.", 409);
  return result;
}

/** FR-A2.9 step 2: the public completion, bound to this existing unit. */
export async function completeFirstActivation(customerId: string, propertyId: string, subscriptionMonths: number, paymentIntentId: string) {
  const form = await unitActivationForm(customerId, propertyId, subscriptionMonths);
  const result = await completeOnboardingForPayment(form, paymentIntentId, { existingPropertyId: propertyId });
  if (!result.success) throw new PortfolioError(result.error ?? "Activation needs review.", 409);
  return result;
}

/**
 * FR-A2.10. One consent for the listed units (M1-Q6), no PaymentIntent, each unit
 * with its own term. All units commit together or none do.
 */
export async function activateLaterUnits(
  customerId: string,
  units: { propertyId: string; subscriptionMonths: number }[],
  consent: { actor: string; accepted: true; requestId: string },
) {
  if (!units.length || units.length > 50 || new Set(units.map((u) => u.propertyId)).size !== units.length) throw new PortfolioError("Choose 1 to 50 different units.", 400);
  if (!newRentalFinancePolicy()) throw new PortfolioError("Unit activation is not available yet. Contact CleanNami.", 503);
  const prior = await priorRequest(db, consent.requestId);
  if (prior) {
    if (prior.entity !== "activation" || prior.entityId !== customerId) throw new PortfolioError("This request ID was used for something else.", 409);
    return { replay: true as const, subscriptionIds: ((prior.after as { subscriptionIds?: string[] })?.subscriptionIds) ?? [] };
  }
  if (await activationKind(customerId) !== "later") throw new PortfolioError("Activate your first unit with its first-clean payment.", 409);
  const c = await account(customerId);
  for (const u of units) {
    if (!Number.isInteger(u.subscriptionMonths) || u.subscriptionMonths < 1 || u.subscriptionMonths > 6) throw new PortfolioError("Choose a term of 1 to 6 months for each unit.", 400);
    await ownedUnit(customerId, u.propertyId);
  }
  // PM-04: a later unit is charged off-session after each clean, so a usable
  // saved card must exist now, verified with the provider, before any job exists.
  const stripe = getStripe();
  if (!stripe) throw new PortfolioError("Payment provider unavailable.", 503);
  if (!c.stripeCustomerId) throw new PortfolioError("No saved payment card on this account.", 409);
  const methods = await stripe.paymentMethods.list({ customer: c.stripeCustomerId, type: "card", limit: 1 });
  if (!methods.data.length) throw new PortfolioError("No saved payment card on this account. Add a card before activating.", 409);

  const startDate = toEasternDateString(new Date());
  const minimum = thirtyDayMinimum(startDate);
  const created = await db.transaction(async (tx) => {
    const [funding] = rows<{ subscription_id: string }>(await tx.execute(sql`select c.subscription_id from rental_finance_contracts c
      join prepaid_entitlements e on e.id=c.entitlement_id where e.customer_id=${customerId}::uuid order by e.created_at limit 1`));
    if (!funding) throw new PortfolioError("Activate your first unit with its first-clean payment.", 409);
    const subscriptionIds: string[] = [];
    const terms: Record<string, unknown>[] = [];
    for (const u of units) {
      const [unit] = await tx.select().from(properties).where(eq(properties.id, u.propertyId)).for("update");
      if (!unit || unit.customerId !== customerId || (unit.setupStatus !== "ready" && unit.setupStatus !== "active")) throw new PortfolioError("A unit changed while activating. Reload and retry.", 409);
      const [before] = rows<{ id: string }>(await tx.execute(sql`select id from subscriptions where property_id=${u.propertyId}::uuid limit 1`));
      if (before) throw new PortfolioError("A unit changed while activating. Reload and retry.", 409);
      const endDate = rentalReactivationEndDate(startDate, u.subscriptionMonths);
      if (endDate < toEasternDateString(new Date(minimum.endsAt))) throw new PortfolioError("Each unit's term must cover its 30-day minimum.", 409);
      const [sub] = await tx.insert(subscriptions).values({ customerId, propertyId: u.propertyId, durationMonths: u.subscriptionMonths,
        startDate, endDate, status: "active", isFirstCleanPrepaid: false }).returning({ id: subscriptions.id });
      const term = { kind: "later_unit_activation", startDate, endDate, minimumEndsAt: minimum.endsAt,
        requestId: `${consent.requestId}:${u.propertyId}`, sourceSubscriptionId: funding.subscription_id };
      await tx.execute(sql`insert into rental_finance_contracts(subscription_id,customer_id,property_id,entitlement_id,policy,reactivation_terms)
        values(${sub.id}::uuid,${customerId}::uuid,${u.propertyId}::uuid,null,${SAVED_CARD_POLICY},${json(term)})`);
      await tx.update(properties).set({ setupStatus: "active", updatedAt: new Date() }).where(eq(properties.id, u.propertyId));
      subscriptionIds.push(sub.id);
      terms.push({ propertyId: u.propertyId, subscriptionId: sub.id, months: u.subscriptionMonths, startDate, endDate });
    }
    await writeAdminAudit(tx, { actor: consent.actor, entity: "activation", entityId: customerId, action: "accept_later_unit_terms",
      requestId: consent.requestId, reason: "Customer accepted saved-card terms in the portal",
      before: null, after: { policy: SAVED_CARD_POLICY, unitIds: units.map((u) => u.propertyId), subscriptionIds, terms,
        payment: "saved_card_after_final_evidence", prepayment: "none", paymentMethodChecked: true } });
    await markAccountActive(tx, customerId, consent.actor, "First unit activation");
    return subscriptionIds;
  });
  // First jobs from each calendar, as the public completion does. Best-effort:
  // the 4-hour sync retries any feed that is temporarily unavailable.
  const sync = new ICalService(db);
  for (const subscriptionId of created) {
    try { await sync.syncCalendar({ subscriptionId }); } catch (error) { console.error("[activateLaterUnits] initial sync failed", subscriptionId, error); }
  }
  return { replay: false as const, subscriptionIds: created };
}

/** Units the customer may activate now, with their activation kind. */
export async function activationOptions(customerId: string) {
  const candidates = await db.select().from(properties).where(and(eq(properties.customerId, customerId), eq(properties.serviceType, "vacation_rental_subscription"),
    sql`${properties.setupStatus} in ('ready','active')`, sql`not exists (select 1 from subscriptions s where s.property_id = ${properties.id})`));
  const ready = candidates.filter((u) => readinessOf(u).ready).map((u) => ({ id: u.id, address: u.address, buildingLabel: u.buildingLabel, unitLabel: u.unitLabel }));
  let kind: Kind | "review";
  try { kind = await activationKind(customerId); } catch { kind = "review"; }
  return { kind, units: ready };
}


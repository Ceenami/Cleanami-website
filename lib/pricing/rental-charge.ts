import { z } from "zod";
import type { PriceDetails, SignupFormData } from "@/lib/validations/bookng-modal";
import { buildRecurringPricingInput, type RecurringPricingProperty } from "@/lib/pricing/recurring-pricing-input";
import { RESOLVER_VERSION, type ResolvedPrice } from "@/lib/pricing/price-resolver";

export class RentalPricingError extends Error {}

const cents = z.number().int().nonnegative().safe();
const drainCadenceSchema = z.enum(["4_weeks", "6_weeks", "2_months", "3_months", "4_months"]);
const chargeSchema = z.object({
  version: z.literal("rental-charge-v1"),
  perCleanCents: cents.min(50),
  drainDue: z.boolean(),
  drainCents: cents,
  drainCadence: drainCadenceSchema.nullable(),
  amountCents: cents.min(50),
  chargeAmountCents: cents,
  skippedPayment: z.boolean(),
  promo: z.object({
    promoCodeId: z.string().min(1),
    code: z.string().min(1),
    discountAmountCents: cents,
  }).strict().nullable(),
}).strict().superRefine((q, ctx) => {
  if (q.amountCents !== q.perCleanCents + q.drainCents ||
      (!q.drainDue && q.drainCents !== 0) ||
      (q.drainDue && !q.drainCadence) ||
      (q.skippedPayment ? q.chargeAmountCents !== 0 || q.promo !== null :
        q.chargeAmountCents < 50 || q.chargeAmountCents + (q.promo?.discountAmountCents ?? 0) !== q.amountCents))
    ctx.addIssue({ code: "custom", message: "Rental charge does not reconcile" });
});

const lineSchema = z.object({
  component: z.enum(["base", "pet", "laundry", "hot_tub_service", "hot_tub_drain", "term_discount", "job_total"]),
  cents: z.number().int().safe(),
  source: z.enum(["engine", "unit_override", "job_override"]),
  overrideId: z.string().uuid().nullable(),
}).strict();

/** 3B M3 (FR-A9.3). Written only when an override applied or the total is $0; a
 * superset of v1, so every v1 reader keeps working. Mirrors SQL
 * `rental_charge_v2_reconciles` (0081), which also guards the column. */
const chargeV2Schema = z.object({
  version: z.literal("rental-charge-v2"),
  resolver: z.literal(RESOLVER_VERSION),
  perCleanCents: cents,
  drainDue: z.boolean(),
  drainCents: cents,
  drainCadence: drainCadenceSchema.nullable(),
  amountCents: cents,
  chargeAmountCents: cents,
  skippedPayment: z.boolean(),
  waived: z.boolean(),
  waivedReason: z.literal("override_waived").nullable(),
  promo: z.object({
    promoCodeId: z.string().min(1),
    code: z.string().min(1),
    discountAmountCents: cents,
  }).strict().nullable(),
  lines: z.array(lineSchema).min(1),
  overrideIds: z.array(z.string().uuid()),
}).strict().superRefine((q, ctx) => {
  const sum = q.lines.reduce((s, l) => s + l.cents, 0);
  const jobTotal = q.lines.some((l) => l.component === "job_total");
  const bad =
    q.amountCents !== q.perCleanCents + q.drainCents || sum !== q.amountCents ||
    q.lines.some((l) => l.cents < 0 && l.component !== "term_discount") ||
    q.lines.some((l) => l.cents > 0 && l.component === "term_discount") ||
    (jobTotal && (q.lines.length !== 1 || q.drainCents !== 0 || q.promo !== null)) ||
    (!q.drainDue && q.drainCents !== 0) || (q.drainDue && !q.drainCadence) ||
    q.waived !== (q.amountCents === 0) || (q.waived !== (q.waivedReason === "override_waived")) ||
    (q.overrideIds.length === 0 && !q.waived) ||
    ((q.waived || q.skippedPayment)
      ? q.chargeAmountCents !== 0 || q.promo !== null
      : q.amountCents < 50 || q.chargeAmountCents < 50 || q.chargeAmountCents + (q.promo?.discountAmountCents ?? 0) !== q.amountCents);
  if (bad) ctx.addIssue({ code: "custom", message: "Rental charge v2 does not reconcile" });
});

export type RentalChargeV1 = z.infer<typeof chargeSchema>;
export type RentalChargeV2 = z.infer<typeof chargeV2Schema>;
export type RentalCharge = RentalChargeV1 | RentalChargeV2;
export type RentalJobAddons = {
  hotTubServiceLevel?: string | null;
  hotTubDrainCadence?: string | null;
};

/** A nullable billing column predates this receipt; present corrupt data fails closed. */
export function readRentalCharge(value: unknown): RentalCharge | null {
  if (value === undefined || value === null) return null;
  const version = (value as { version?: unknown })?.version;
  const result = version === "rental-charge-v2" ? chargeV2Schema.safeParse(value) : chargeSchema.safeParse(value);
  if (!result.success) throw new RentalPricingError("The frozen rental charge needs review. No authorization was attempted.");
  return result.data;
}

/** The issued job says which tub work is due; a later property edit cannot add
 * work or remove an already scheduled drain from this visit's charge. */
export function rentalJobPricingInput(
  property: RecurringPricingProperty,
  months: number,
  snapshot: RentalJobAddons | null,
): SignupFormData & { priceOverrideCents: number | null } {
  const input = buildRecurringPricingInput(property, months);
  const level = snapshot?.hotTubServiceLevel;
  if (level === "none" || level === "basic" || level === "deep_clean") {
    input.hasHotTub = level !== "none";
    input.hotTubService = level !== "none";
    input.hotTubDrain = level === "deep_clean";
    input.hotTubDrainCadence = snapshot?.hotTubDrainCadence ?? null;
  } else if (property.hotTubDrain) {
    throw new RentalPricingError("This job has no recorded hot-tub service plan. Please review its scope before billing.");
  }
  const laundryService = input.laundryService;
  if (laundryService !== "none" && laundryService !== "in_unit" && laundryService !== "off_site")
    throw new RentalPricingError("This job has an unsupported laundry service. Please review its scope before billing.");
  const cadence = input.hotTubDrainCadence ? drainCadenceSchema.safeParse(input.hotTubDrainCadence) : null;
  if (cadence && !cadence.success)
    throw new RentalPricingError("This job has an unsupported hot-tub cadence. Please review its scope before billing.");
  return {
    ...input, laundryService,
    laundryLoads: input.laundryLoads ?? undefined,
    hotTubDrainCadence: cadence?.success ? cadence.data : undefined,
  };
}

export function buildRentalCharge(
  price: PriceDetails,
  snapshot: RentalJobAddons | null,
  skippedPayment: boolean,
): RentalCharge {
  const drainDue = snapshot?.hotTubServiceLevel === "deep_clean";
  const drainCadence = drainDue ? snapshot?.hotTubDrainCadence ?? null : null;
  if (drainDue && (!drainCadence || price.periodicCharges.length !== 1 || price.periodicCharges[0].cadence !== drainCadence))
    throw new RentalPricingError("The scheduled hot-tub drain charge is not configured. Please review this job before billing.");
  const perCleanCents = Math.round(price.totalPerClean * 100);
  const drainCents = drainDue ? Math.round(price.periodicCharges[0].amount * 100) : 0;
  const amountCents = perCleanCents + drainCents;
  return readRentalCharge({
    version: "rental-charge-v1", perCleanCents, drainDue, drainCents, drainCadence,
    amountCents, chargeAmountCents: skippedPayment ? 0 : amountCents,
    skippedPayment, promo: null,
  })!;
}

/** v2 receipt from an `overrides`-mode resolution (FR-A9.3). $0 = waived: no charge,
 * no PaymentIntent (FR-A9.4). Engine and legacy modes keep `buildRentalCharge` (v1). */
export function buildRentalChargeV2(resolved: ResolvedPrice, skippedPayment: boolean): RentalChargeV2 {
  if (resolved.mode !== "overrides") throw new RentalPricingError("Only an override price uses the v2 receipt");
  const charge = resolved.waived || skippedPayment ? 0 : resolved.amountCents;
  return readRentalCharge({
    version: "rental-charge-v2", resolver: RESOLVER_VERSION,
    perCleanCents: resolved.perCleanCents, drainDue: resolved.drainDue, drainCents: resolved.drainCents,
    drainCadence: resolved.drainDue ? resolved.drainCadence : null,
    amountCents: resolved.amountCents, chargeAmountCents: charge, skippedPayment,
    waived: resolved.waived, waivedReason: resolved.waived ? "override_waived" : null, promo: null,
    lines: resolved.lines.map((l) => ({ component: l.component, cents: l.cents, source: l.source, overrideId: l.overrideId })),
    overrideIds: resolved.overrideIds,
  }) as RentalChargeV2;
}

/** True when the frozen receipt collects nothing (owner/VIP skip or a $0 override):
 * no PaymentIntent, no provider operation (FR-A9.4, INV-04). */
export function chargeCollectsNothing(charge: RentalCharge): boolean {
  return charge.skippedPayment || (charge.version === "rental-charge-v2" && charge.waived) || charge.chargeAmountCents === 0;
}

/** A promo can join a charged, non-whole-job receipt only (SQL refuses the rest too). */
export function promoAllowed(charge: RentalCharge): boolean {
  if (charge.skippedPayment) return false;
  if (charge.version === "rental-charge-v2") return !charge.waived && !charge.lines.some((l) => l.component === "job_total");
  return true;
}

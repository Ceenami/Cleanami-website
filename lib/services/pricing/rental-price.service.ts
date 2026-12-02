import "server-only";
import { db } from "@/db";
import { sql } from "drizzle-orm";
import { PricingService } from "@/lib/services/pricing.service";
import {
  buildRentalCharge,
  buildRentalChargeV2,
  rentalJobPricingInput,
  RentalPricingError,
  type RentalCharge,
  type RentalJobAddons,
} from "@/lib/pricing/rental-charge";
import { buildRecurringPricingInput, type RecurringPricingProperty } from "@/lib/pricing/recurring-pricing-input";
import { rentalQuoteRefusal } from "@/lib/pricing/rental-quote-refusal";
import { applicableOverrides, PriceResolutionError, resolvePrice, type OverrideRow, type ResolvedPrice } from "@/lib/pricing/price-resolver";
import { toEasternDateString } from "@/lib/time/eastern";
import type { PriceDetails, SignupFormData } from "@/lib/validations/bookng-modal";

/**
 * 3B M3 FR-A9.1: the single rental price source. Quote, admin/customer preview,
 * recurring freeze (pre-authorize and 3A finance quote), late-cancel freeze, promo
 * preview and extra cleans all call `priceRental`, so the amount shown, the frozen
 * receipt and the Stripe amount come from one calculation (INV-01).
 *
 * Engine and legacy modes return today's exact `calculatePrice` output and the v1
 * receipt from today's `buildRentalCharge` (INV-10, INV-12). Override mode returns
 * integer-cent lines and a v2 receipt.
 */
type Writer = Pick<typeof db, "execute">;
type PricingInput = SignupFormData & { priceOverrideCents?: number | null };

export type PricedRental = {
  resolved: ResolvedPrice | null;
  /** Refusal text for the customer/admin; null when chargeable. */
  refusal: string | null;
  /** Today's engine (legacy column ignored) and legacy outputs, for previews. */
  engine: PriceDetails;
  legacy: PriceDetails | null;
  input: PricingInput;
  /** The receipt candidate the freeze would store (v1 for engine/legacy, v2 for overrides). */
  candidate: (skippedPayment: boolean) => RentalCharge;
};

const pricing = new PricingService();

/** Live rows for a unit, plus this job's rows. Sequential single query (no Promise.all). */
export async function loadPriceOverrides(propertyId: string, jobId: string | null, writer: Writer = db): Promise<OverrideRow[]> {
  const result = await writer.execute(sql`select id, scope, job_id, component, amount_cents, to_char(effective_from, 'YYYY-MM-DD') effective_from, source, revoked_at
    from price_overrides where property_id = ${propertyId}::uuid and revoked_at is null
      and (scope = 'property' or job_id = ${jobId}::uuid)`).catch((error) => {
    // Before 0081 is applied the table is absent: no overrides exist (code assumes the
    // schema per DEC-026, but a missing table must never read as "free").
    if (String((error as { cause?: { code?: string } })?.cause?.code ?? (error as { code?: string }).code) === "42P01") return [];
    throw error;
  });
  const list = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Record<string, unknown>[];
  return list.map((r) => ({
    id: String(r.id), scope: r.scope as OverrideRow["scope"], jobId: (r.job_id as string | null) ?? null,
    component: r.component as OverrideRow["component"], amountCents: Number(r.amount_cents),
    effectiveFrom: String(r.effective_from), source: r.source as OverrideRow["source"], revokedAt: (r.revoked_at as string | null) ?? null,
  }));
}

export type PriceRentalRequest = {
  propertyId: string;
  /** Final engine input (snapshot and issued add-ons already applied by the caller). */
  input: PricingInput;
  jobId: string | null;
  /** The clean's start; null for a quote (today, Eastern). */
  cleanStart: Date | null;
  snapshot: RentalJobAddons | null;
  hasPromo: boolean;
  /** Extra rows for an admin preview (proposed, not saved) and ids to treat as revoked. */
  preview?: { add?: OverrideRow[]; revoke?: string[] };
};

export async function priceRental(req: PriceRentalRequest, writer: Writer = db): Promise<PricedRental> {
  const legacyCents = req.input.priceOverrideCents ?? null;
  const engine = await pricing.calculatePrice({ ...req.input, priceOverrideCents: null } as SignupFormData);
  const legacy = (legacyCents ?? 0) > 0 ? await pricing.calculatePrice(req.input as SignupFormData) : null;
  let overrides = await loadPriceOverrides(req.propertyId, req.jobId, writer);
  if (req.preview) {
    const revoke = new Set(req.preview.revoke ?? []);
    overrides = [...overrides.filter((o) => !revoke.has(o.id)), ...(req.preview.add ?? [])];
  }
  const drainDue = req.snapshot?.hotTubServiceLevel === "deep_clean";
  const laundry = req.input.laundryService;
  const cleanDay = toEasternDateString(req.cleanStart ?? new Date());
  const home = { bedrooms: req.input.bedrooms, bathrooms: req.input.bathrooms, sqft: req.input.sqft };
  // Today's refusal, in today's order (refusal before the drain check), for the
  // engine and legacy modes (INV-10: same outcome and same office note).
  const todayRefusal = rentalQuoteRefusal(legacy ?? engine, home);
  let resolved: ResolvedPrice | null = null;
  let refusal: string | null = null;
  try {
    resolved = resolvePrice({
      engine, legacy, legacyOverrideCents: legacyCents, overrides,
      cleanDay, jobId: req.jobId,
      drainDue, drainCadence: drainDue ? req.snapshot?.hotTubDrainCadence ?? null : null,
      service: { pets: !!req.input.petsAllowed, laundry: laundry === "in_unit" || laundry === "off_site",
        hotTubService: !!req.input.hasHotTub && !!req.input.hotTubService },
      hasPromo: req.hasPromo,
    });
  } catch (error) {
    if (!(error instanceof PriceResolutionError)) throw error;
    const overridesApply = applicableOverrides(overrides, cleanDay, req.jobId).size > 0;
    refusal = (!overridesApply && todayRefusal) || error.message;
  }
  if (resolved && resolved.mode !== "overrides") refusal = todayRefusal;
  // A negotiated price never supplies a reviewed staffing plan (today's rule, kept).
  if (resolved?.mode === "overrides") refusal = rentalQuoteRefusal({ pricingUnavailable: false, isCustomQuote: false, laundryLoadsMissing: false }, home);
  const snapshot = req.snapshot;
  return {
    resolved, refusal, engine, legacy, input: req.input,
    candidate: (skippedPayment: boolean) => {
      if (refusal || !resolved) throw new RentalPricingError(refusal ?? "Price could not be resolved");
      const charge = resolved.mode === "overrides"
        ? buildRentalChargeV2(resolved, skippedPayment)
        : buildRentalCharge(resolved.mode === "legacy" ? legacy! : engine, snapshot, skippedPayment);
      // INV-01: the receipt (and so the Stripe amount) must equal what previews show.
      // Engine/legacy receipts are today's v1 builder, so check them against the resolver.
      if (charge.amountCents !== resolved.amountCents || charge.drainCents !== resolved.drainCents)
        throw new RentalPricingError("The price preview and the billing calculation disagree. Office review is required before billing.");
      return charge;
    },
  };
}

/** A recurring/issued rental clean (pre-authorize, finance quote, late-cancel freeze, promo preview). */
export async function priceRentalJob(args: {
  property: RecurringPricingProperty & { id: string };
  months: number;
  snapshot: RentalJobAddons | null;
  jobId: string;
  cleanStart: Date | null;
  hasPromo: boolean;
  /** 3A finance quotes price the issued laundry/pet add-ons, not today's edits. */
  issuedAddons?: boolean;
}, writer: Writer = db) {
  const input: PricingInput = rentalJobPricingInput(args.property, args.months, args.snapshot);
  if (args.issuedAddons) {
    const s = args.snapshot as (RentalJobAddons & { laundryType?: string; laundryLoads?: number | null; petsAllowed?: boolean }) | null;
    input.laundryService = (s?.laundryType as typeof input.laundryService) ?? input.laundryService;
    input.laundryLoads = s?.laundryLoads ?? input.laundryLoads;
    input.petsAllowed = s?.petsAllowed ?? input.petsAllowed;
  }
  return priceRental({ propertyId: args.property.id, input, jobId: args.jobId, cleanStart: args.cleanStart,
    snapshot: args.snapshot, hasPromo: args.hasPromo }, writer);
}

/** A per-clean quote for a unit with no job (customer quote, extra clean, admin preview). */
export async function priceRentalQuote(args: {
  property: RecurringPricingProperty & { id: string };
  months: number;
  cleanStart?: Date | null;
  preview?: PriceRentalRequest["preview"];
}, writer: Writer = db) {
  const input = buildRecurringPricingInput(args.property, args.months) as PricingInput;
  return priceRental({ propertyId: args.property.id, input, jobId: null, cleanStart: args.cleanStart ?? null,
    snapshot: null, hasPromo: false, preview: args.preview }, writer);
}

export { chargeCollectsNothing } from "@/lib/pricing/rental-charge";

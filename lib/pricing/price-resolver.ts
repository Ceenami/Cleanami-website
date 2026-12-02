/**
 * Phase 3B M3 price resolver (PRD §8.9 B-D7, FR-A9.1). Pure: no DB, no provider.
 *
 * Modes, decided per clean:
 *  - `engine`    no override applies → today's engine output, untouched (receipt v1).
 *  - `legacy`    the unit still has `price_override_cents > 0` and no accepted cutover
 *                covers this clean → today's legacy output, untouched (receipt v1). The
 *                legacy column absorbs every add-on and the term discount, as before.
 *  - `overrides` at least one applicable override row → integer-cent line items (v2).
 *
 * Override rules (client N-Q08, N-D2; owner answers 2 Dec, M3 trace §0):
 *  - precedence per component: job override > unit override > engine (S23 §04);
 *  - a unit row applies when its `effectiveFrom` ≤ the clean's Eastern day; the newest
 *    such row wins;
 *  - `base` replaces base + sqft + large-property surcharge; with a base override no
 *    line gets the term discount (OA-1, Q-C3);
 *  - add-on overrides apply only when the add-on is part of the service; `0` waives it;
 *    an overridden line is exact and never discounted (OA-5);
 *  - `job_total` replaces the whole job charge, drain included (OA-2), and never
 *    combines with a promo;
 *  - `0 < total < 50¢` cannot be charged and is refused; `0` is waived (no PaymentIntent).
 */
import type { PriceDetails } from "@/lib/validations/bookng-modal";

export const RESOLVER_VERSION = "price-resolver-2026-12-02" as const;

export type OverrideComponent = "base" | "pet" | "laundry" | "hot_tub_service" | "hot_tub_drain" | "job_total";
export type LineComponent = Exclude<OverrideComponent, never> | "term_discount";
export type LineSource = "engine" | "unit_override" | "job_override";

export type OverrideRow = {
  id: string;
  scope: "property" | "job";
  jobId: string | null;
  component: OverrideComponent;
  amountCents: number;
  /** YYYY-MM-DD (Eastern). */
  effectiveFrom: string;
  source: "admin" | "cutover";
  revokedAt: Date | string | null;
};

export type ResolvedLine = { component: LineComponent; cents: number; source: LineSource; overrideId: string | null };

export type ResolvedPrice = {
  mode: "engine" | "legacy" | "overrides";
  /** Charged lines; they sum to `amountCents` exactly. */
  lines: ResolvedLine[];
  /** Engine lines an override replaced (display only). */
  replaced: ResolvedLine[];
  /** Override rows that exist but do not apply to this clean (display only). */
  ignored: { id: string; component: OverrideComponent; why: string }[];
  perCleanCents: number;
  drainDue: boolean;
  drainCents: number;
  drainCadence: string | null;
  amountCents: number;
  discountRate: number;
  overrideIds: string[];
  waived: boolean;
};

export type ResolveInput = {
  /** Engine output with the legacy column ignored (`priceOverrideCents: null`). */
  engine: PriceDetails;
  /** Engine output with the legacy column applied; required when `legacyOverrideCents > 0`. */
  legacy: PriceDetails | null;
  legacyOverrideCents: number | null;
  /** Live override rows for this unit (and this job, if any). Revoked rows are ignored. */
  overrides: OverrideRow[];
  /** Eastern clean day, YYYY-MM-DD. For a quote with no job: today (Eastern). */
  cleanDay: string;
  jobId: string | null;
  drainDue: boolean;
  drainCadence: string | null;
  /** Which add-ons are part of this clean's service. */
  service: { pets: boolean; laundry: boolean; hotTubService: boolean };
  /** A promo is attached to the job (job_total cannot combine with it). */
  hasPromo: boolean;
};

export class PriceResolutionError extends Error {}

const cents = (dollars: number) => Math.round(dollars * 100);
/** Exact half-up `value × rate` for whole cents and a rate with ≤ 4 decimals. */
export function discountCents(value: number, rate: number): number {
  const bp = Math.round(rate * 10000);
  if (!Number.isSafeInteger(value) || value < 0) throw new PriceResolutionError("Discount base must be whole cents");
  return Math.floor((value * bp + 5000) / 10000);
}

/** The winning row per component for this clean (job > unit; newest effective unit row). */
export function applicableOverrides(rows: OverrideRow[], cleanDay: string, jobId: string | null) {
  const won = new Map<OverrideComponent, { row: OverrideRow; source: LineSource }>();
  const live = rows.filter((r) => !r.revokedAt);
  for (const r of live) {
    if (r.scope !== "property") continue;
    if (r.effectiveFrom > cleanDay) continue;
    const prior = won.get(r.component);
    if (!prior || prior.row.effectiveFrom < r.effectiveFrom) won.set(r.component, { row: r, source: "unit_override" });
  }
  for (const r of live) {
    if (r.scope !== "job" || !jobId || r.jobId !== jobId) continue;
    won.set(r.component, { row: r, source: "job_override" });
  }
  return won;
}

function assertWholeCents(n: number, what: string) {
  if (!Number.isSafeInteger(n) || n < 0) throw new PriceResolutionError(`${what} must be whole, non-negative cents`);
}

export function resolvePrice(input: ResolveInput): ResolvedPrice {
  const { engine, drainDue } = input;
  const drainCadence = drainDue ? input.drainCadence : null;
  const engineDrain = drainDue ? engine.periodicCharges?.[0] : undefined;
  if (drainDue && (!drainCadence || engine.periodicCharges?.length !== 1 || engineDrain?.cadence !== drainCadence))
    throw new PriceResolutionError("The scheduled hot-tub drain charge is not configured. Please review this job before billing.");
  const engineDrainCents = engineDrain ? cents(engineDrain.amount) : 0;

  const won = applicableOverrides(input.overrides, input.cleanDay, input.jobId);
  const ignored: ResolvedPrice["ignored"] = [];
  const applies: Record<OverrideComponent, boolean> = {
    base: true, job_total: true, pet: input.service.pets, laundry: input.service.laundry,
    hot_tub_service: input.service.hotTubService, hot_tub_drain: drainDue,
  };
  for (const [component, w] of [...won]) {
    if (!applies[component]) {
      ignored.push({ id: w.row.id, component, why: component === "hot_tub_drain" ? "no drain is due on this clean" : "this add-on is not part of the unit's service" });
      won.delete(component);
    }
  }
  for (const r of input.overrides) if (!r.revokedAt && r.scope === "property" && r.effectiveFrom > input.cleanDay)
    ignored.push({ id: r.id, component: r.component, why: `effective from ${r.effectiveFrom}` });

  const base = { lines: [] as ResolvedLine[], replaced: [] as ResolvedLine[], ignored, drainDue, drainCadence };

  if (won.size === 0) {
    const legacy = (input.legacyOverrideCents ?? 0) > 0;
    const price = legacy ? input.legacy : engine;
    if (!price) throw new PriceResolutionError("Legacy custom price requires its calculation");
    const perCleanCents = cents(price.totalPerClean);
    const amountCents = perCleanCents + engineDrainCents;
    const lines: ResolvedLine[] = legacy
      ? [{ component: "base", cents: perCleanCents, source: "unit_override", overrideId: null }]
      : engineLines(engine, perCleanCents);
    if (engineDrainCents) lines.push({ component: "hot_tub_drain", cents: engineDrainCents, source: "engine", overrideId: null });
    return { ...base, mode: legacy ? "legacy" : "engine", lines, perCleanCents, drainCents: engineDrainCents, amountCents,
      discountRate: price.discountRate, overrideIds: [], waived: false };
  }

  for (const w of won.values()) assertWholeCents(w.row.amountCents, "Override amount");
  const ids = [...new Set([...won.values()].map((w) => w.row.id))];
  const total = won.get("job_total");
  const eng = {
    base: cents(engine.basePrice) + cents(engine.sqftSurcharge) + cents(engine.largePropertySurcharge),
    pet: input.service.pets ? cents(engine.petFee) : 0,
    laundry: input.service.laundry ? cents(engine.laundryCost) : 0,
    hot_tub_service: input.service.hotTubService ? cents(engine.hotTubCost) : 0,
  };
  const engineReplaced = (): ResolvedLine[] => {
    const r: ResolvedLine[] = [{ component: "base", cents: eng.base, source: "engine", overrideId: null }];
    if (input.service.pets) r.push({ component: "pet", cents: eng.pet, source: "engine", overrideId: null });
    if (input.service.laundry) r.push({ component: "laundry", cents: eng.laundry, source: "engine", overrideId: null });
    if (input.service.hotTubService) r.push({ component: "hot_tub_service", cents: eng.hot_tub_service, source: "engine", overrideId: null });
    if (drainDue) r.push({ component: "hot_tub_drain", cents: engineDrainCents, source: "engine", overrideId: null });
    return r;
  };

  if (total) {
    if (input.hasPromo) throw new PriceResolutionError("A promo code cannot combine with a whole-job price.");
    const amountCents = total.row.amountCents;
    if (amountCents > 0 && amountCents < 50) throw new PriceResolutionError("A price between $0.01 and $0.49 cannot be charged.");
    return { ...base, mode: "overrides",
      lines: [{ component: "job_total", cents: amountCents, source: total.source, overrideId: total.row.id }],
      replaced: engineReplaced(), perCleanCents: amountCents, drainCents: 0, amountCents, discountRate: 0,
      overrideIds: [total.row.id], waived: amountCents === 0 };
  }

  // Engine lines that are still engine-priced must be computable.
  if (engine.pricingUnavailable) throw new PriceResolutionError("Pricing is temporarily unavailable. Please contact CleanNami support.");
  if (engine.isCustomQuote && !won.has("base"))
    throw new PriceResolutionError("This property needs a custom base price before it can be charged.");
  if (input.service.laundry && engine.laundryLoadsMissing && !won.has("laundry"))
    throw new PriceResolutionError("Laundry loads are missing. Add the load count or override the laundry price.");

  const lines: ResolvedLine[] = [];
  const replaced: ResolvedLine[] = [];
  const pick = (component: "base" | "pet" | "laundry" | "hot_tub_service", engineCents: number) => {
    const w = won.get(component);
    if (w) {
      lines.push({ component, cents: w.row.amountCents, source: w.source, overrideId: w.row.id });
      replaced.push({ component, cents: engineCents, source: "engine", overrideId: null });
    } else lines.push({ component, cents: engineCents, source: "engine", overrideId: null });
  };
  pick("base", eng.base);
  if (input.service.pets) pick("pet", eng.pet);
  if (input.service.laundry) pick("laundry", eng.laundry);
  if (input.service.hotTubService) pick("hot_tub_service", eng.hot_tub_service);
  const discountRate = won.has("base") ? 0 : engine.discountRate;
  const engineSubtotal = lines.filter((l) => l.source === "engine").reduce((s, l) => s + l.cents, 0);
  // Exact half-up on integer cents; but when no per-clean line is overridden (e.g. only
  // a drain override), keep the engine's own per-clean total so untouched lines never
  // move by a float-rounding cent (review finding). The two agree to within 1 cent.
  const exactDiscount = discountCents(engineSubtotal, discountRate);
  const engineDiscount = engineSubtotal - cents(engine.totalPerClean);
  const discount = lines.every((l) => l.source === "engine") && Math.abs(engineDiscount - exactDiscount) <= 1
    ? engineDiscount : exactDiscount;
  if (discount > 0) lines.push({ component: "term_discount", cents: -discount, source: "engine", overrideId: null });
  const perCleanCents = lines.reduce((s, l) => s + l.cents, 0);
  let drainCents = 0;
  if (drainDue) {
    const w = won.get("hot_tub_drain");
    drainCents = w ? w.row.amountCents : engineDrainCents;
    lines.push(w ? { component: "hot_tub_drain", cents: drainCents, source: w.source, overrideId: w.row.id }
      : { component: "hot_tub_drain", cents: drainCents, source: "engine", overrideId: null });
    if (w) replaced.push({ component: "hot_tub_drain", cents: engineDrainCents, source: "engine", overrideId: null });
  }
  const amountCents = perCleanCents + drainCents;
  if (perCleanCents < 0) throw new PriceResolutionError("Resolved price is negative");
  if (amountCents > 0 && amountCents < 50) throw new PriceResolutionError("A price between $0.01 and $0.49 cannot be charged.");
  return { ...base, mode: "overrides", lines, replaced, perCleanCents, drainCents, amountCents, discountRate,
    overrideIds: ids, waived: amountCents === 0 };
}

/** Display lines for an engine-priced clean that reconcile to today's total exactly. */
function engineLines(engine: PriceDetails, perCleanCents: number): ResolvedLine[] {
  const l: ResolvedLine[] = [
    { component: "base", cents: cents(engine.basePrice) + cents(engine.sqftSurcharge) + cents(engine.largePropertySurcharge), source: "engine", overrideId: null },
  ];
  if (engine.petFee) l.push({ component: "pet", cents: cents(engine.petFee), source: "engine", overrideId: null });
  if (engine.laundryCost) l.push({ component: "laundry", cents: cents(engine.laundryCost), source: "engine", overrideId: null });
  if (engine.hotTubCost) l.push({ component: "hot_tub_service", cents: cents(engine.hotTubCost), source: "engine", overrideId: null });
  const sum = l.reduce((s, x) => s + x.cents, 0);
  if (sum !== perCleanCents) l.push({ component: "term_discount", cents: perCleanCents - sum, source: "engine", overrideId: null });
  return l;
}

/** Customer/admin labels. */
export const COMPONENT_LABEL: Record<LineComponent, string> = {
  base: "Base cleaning (incl. size surcharges)", pet: "Pet fee", laundry: "Laundry", hot_tub_service: "Hot tub service",
  hot_tub_drain: "Hot tub drain & refill", job_total: "Whole-job price", term_discount: "Subscription term discount",
};

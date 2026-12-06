import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { sql } from "drizzle-orm";
import { PortfolioError, lockRequest } from "@/lib/services/portfolio/audit";
import { requireServiceableProperty } from "@/lib/properties/serviceable";
import { readRentalCharge, type RentalJobAddons } from "@/lib/pricing/rental-charge";
import { COMPONENT_LABEL, type OverrideComponent, type OverrideRow } from "@/lib/pricing/price-resolver";
import { computeCleanerPay, DEFAULT_HOURLY_RATE_CENTS } from "@/lib/pricing/cleaner-pay";
import { toEasternDateString } from "@/lib/time/eastern";
import { addDays } from "@/lib/pricing/drain-cadence";
import { estimatedStripeFeeCents } from "@/lib/pricing/card-fee";
import { calculateJobStaffing } from "@/lib/pricing/staffing-logic";
import { loadHotTubTimeAdditions } from "@/lib/pricing/hot-tub-time";

/** Placeholder id for modelled teammates in a whole-unit pay preview (never a real cleaner). */
const TEAMMATE = "teammate";
import { sendPriceChangeNoticeEmail } from "@/lib/services/email.service";
import { priceRental, priceRentalJob, priceRentalQuote, type PricedRental } from "./rental-price.service";

/**
 * 3B M3 FR-A9.2/A9.5/A9.6/A9.7 admin overrides. The SQL guards in 0081 are the
 * authority (rental-only, "price is locked", promo vs whole-job total, legacy
 * coexistence, cutover gate, Super Admin above engine pay, append-only history and
 * the audit row). This service previews with the shared price source, then inserts
 * and translates the guard's refusal into a sentence the admin can act on.
 * Sequential queries only.
 */
type Row = Record<string, unknown>;
const list = (r: unknown) => (Array.isArray(r) ? r : (r as { rows?: unknown[] }).rows ?? []) as Row[];

export type AdminActor = { supabaseUserId: string };
type Resolved = { userId: string; role: "admin" | "super_admin"; actor: string };

async function resolveActor(a: AdminActor): Promise<Resolved> {
  const [u] = list(await db.execute(sql`select id, role from users where supabase_user_id = ${a.supabaseUserId}::uuid`));
  if (!u || (u.role !== "admin" && u.role !== "super_admin")) throw new PortfolioError("Admin access is required.", 403);
  return { userId: String(u.id), role: u.role as Resolved["role"], actor: a.supabaseUserId };
}

const GUARD_MESSAGES: [string, string, number][] = [
  ["price is locked", "Price is locked: this clean's price is already frozen. Change it before it is billed, or handle it as a refund.", 409],
  ["price_override_requires_admin", "Admin access is required.", 403],
  ["price_override_rental_only", "Price overrides apply to rental units only.", 409],
  ["price_override_job_mismatch", "That clean does not belong to this unit.", 409],
  ["promo_and_job_total_cannot_combine", "A whole-job price cannot combine with a promo code on the same clean. Remove the promo first.", 409],
  ["legacy_custom_price_applies: only", "This unit still has its old all-in custom price, so only a whole-job total can override a clean until its cutover takes effect.", 409],
  ["legacy_custom_price_applies: use", "This unit still has its old all-in custom price. Use the existing-override cutover review instead.", 409],
  ["first_clean_is_prepaid", "This unit's first clean is prepaid at the purchased amount. Job price overrides are available after it is applied.", 409],
  ["price_override_effective_date_in_past", "The effective date cannot be in the past.", 400],
  ["cutover_requires_super_admin", "Accepting a cutover needs a Super Admin.", 403],
  ["cutover_legacy_mismatch", "The old custom price changed. Reload the cutover review.", 409],
  ["cutover_notice_period", "The new price can take effect at least 7 days from today (customer notice).", 409],
  ["pay_override_requires_super_admin", "Pay above the engine amount, or a pay override for a whole unit, needs a Super Admin.", 403],
  ["pay_override_requires_admin", "Admin access is required.", 403],
  ["pay_override_rental_only", "Pay overrides apply to rental units only.", 409],
  ["pay_override_job_mismatch", "That clean does not belong to this unit.", 409],
  ["pay_override_job_started", "This clean has started or ended; its pay is already settled by its frozen terms.", 409],
  ["pay_override_unknown_cleaner", "Choose an existing cleaner.", 400],
  ["_is_immutable", "This override was already revoked.", 409],
  ["price_overrides_live", "A live override already exists for this item and date. Revoke it first.", 409],
  ["pay_overrides_live", "A live pay override already exists for this scope and cleaner. Revoke it first.", 409],
];

function dbText(error: unknown): string {
  const parts: string[] = [];
  for (let e = error as { message?: string; cause?: unknown; constraint?: string; constraint_name?: string } | undefined, i = 0; e && i < 5; e = e.cause as typeof e, i++)
    parts.push(String(e.message ?? ""), String(e.constraint ?? e.constraint_name ?? ""));
  return parts.join(" | ");
}
function translate(error: unknown): never {
  if (error instanceof PortfolioError) throw error;
  const text = dbText(error);
  for (const [key, message, status] of GUARD_MESSAGES) if (text.includes(key)) throw new PortfolioError(message, status);
  if (/violates check constraint/.test(text)) throw new PortfolioError("Check the amount, reason and dates.", 400);
  throw error;
}

/** A replayed request ID must carry the same change; otherwise refuse (never report another row as saved). */
function sameRequest(saved: unknown[], asked: unknown[]) {
  const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v ?? null);
  if (saved.some((v, i) => norm(v) !== norm(asked[i])))
    throw new PortfolioError("This request ID was used for something else.", 409);
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

async function unitFor(propertyId: string) {
  const unit = await db.query.properties.findFirst({ where: (p, { eq }) => eq(p.id, propertyId) });
  if (!unit) throw new PortfolioError("Unit not found.", 404);
  if (unit.serviceType !== "vacation_rental_subscription") throw new PortfolioError("Overrides apply to rental units only.", 409);
  const [s] = list(await db.execute(sql`select duration_months from subscriptions where property_id = ${propertyId}::uuid
    order by (status = 'active') desc, created_at desc limit 1`));
  return { unit: requireServiceableProperty(unit), months: Number(s?.duration_months ?? 1) };
}

async function jobFor(propertyId: string, jobId: string) {
  const job = await db.query.jobs.findFirst({ where: (j, { eq }) => eq(j.id, jobId), with: { subscription: true } });
  if (!job || job.propertyId !== propertyId) throw new PortfolioError("That clean does not belong to this unit.", 409);
  if (job.serviceType !== "vacation_rental_subscription") throw new PortfolioError("Overrides apply to rental cleans only.", 409);
  return job;
}

export type PriceOverrideInput = {
  propertyId: string;
  jobId: string | null;
  component: OverrideComponent;
  amountCents: number;
  reason: string;
  effectiveFrom: string | null;
};

function summarize(p: PricedRental) {
  return {
    refusal: p.refusal,
    mode: p.resolved?.mode ?? null,
    lines: p.resolved?.lines.map((l) => ({ ...l, label: COMPONENT_LABEL[l.component] })) ?? [],
    replaced: p.resolved?.replaced.map((l) => ({ ...l, label: COMPONENT_LABEL[l.component] })) ?? [],
    ignored: p.resolved?.ignored ?? [],
    perCleanCents: p.resolved?.perCleanCents ?? null,
    drainCents: p.resolved?.drainCents ?? null,
    amountCents: p.resolved?.amountCents ?? null,
    waived: p.resolved?.waived ?? false,
    engineCents: Math.round(p.engine.totalPerClean * 100),
    legacyCents: p.legacy ? Math.round(p.legacy.totalPerClean * 100) : null,
  };
}

/** Price as it stands and as it would be with `add`/`revoke` (nothing is saved). */
async function pricePair(propertyId: string, jobId: string | null, day: string | null, add: OverrideRow[], revoke: string[]) {
  const { unit, months } = await unitFor(propertyId);
  const cleanStart = day ? new Date(`${day}T17:00:00Z`) : null;
  if (!jobId) {
    const before = await priceRentalQuote({ property: unit, months, cleanStart });
    const after = await priceRentalQuote({ property: unit, months, cleanStart, preview: { add, revoke } });
    return { before: summarize(before), after: summarize(after), frozen: null };
  }
  const job = await jobFor(propertyId, jobId);
  const frozen = readRentalCharge(job.rentalCharge);
  const args = { property: unit, months: job.subscription?.durationMonths ?? months, snapshot: job.addonsSnapshot as RentalJobAddons | null,
    jobId, cleanStart: job.checkInTime, hasPromo: !!job.promoCodeId };
  const before = await priceRentalJob(args);
  const after = await priceRental({ propertyId, input: before.input, jobId, cleanStart: job.checkInTime,
    snapshot: args.snapshot, hasPromo: args.hasPromo, preview: { add, revoke } });
  return { before: summarize(before), after: summarize(after), frozen };
}

function proposedRow(input: PriceOverrideInput): OverrideRow {
  const today = toEasternDateString(new Date());
  return { id: randomUUID(), scope: input.jobId ? "job" : "property", jobId: input.jobId, component: input.component,
    amountCents: input.amountCents, effectiveFrom: input.jobId ? today : input.effectiveFrom ?? today, source: "admin", revokedAt: null };
}

export async function listPriceOverrides(propertyId: string) {
  await unitFor(propertyId);
  const rows = list(await db.execute(sql`select o.id, o.scope, o.job_id, o.component, o.amount_cents, o.reason,
      to_char(o.effective_from, 'YYYY-MM-DD') effective_from, o.source, o.client_confirmation, o.legacy_cents,
      o.created_by, o.created_at, o.revoked_at, o.revoked_by, o.revoke_reason,
      to_char(j.check_in_time at time zone 'America/New_York', 'YYYY-MM-DD') clean_day,
      public.job_price_is_locked(o.job_id) locked
    from price_overrides o left join jobs j on j.id = o.job_id
    where o.property_id = ${propertyId}::uuid order by o.created_at desc limit 200`));
  const current = await pricePair(propertyId, null, null, [], []);
  return { overrides: rows, current: current.before, cleans: await upcomingCleans(propertyId) };
}

/**
 * The unit's cleans an admin can still target, so the panel offers dates instead of
 * asking for job ids. From the start of today (Eastern), not finished or canceled.
 * Start times are ISO (UTC) so every browser parses them.
 */
async function upcomingCleans(propertyId: string) {
  return list(await db.execute(sql`select j.id, j.status::text status,
      to_char(j.check_in_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') starts_at,
      public.job_price_is_locked(j.id) price_locked,
      (select string_agg(c.full_name, ', ' order by c.full_name) from jobs_to_cleaners jc join cleaners c on c.id = jc.cleaner_id
        where jc.job_id = j.id and jc.role::text in ('primary','laundry_lead')) cleaners
    from jobs j
    where j.property_id = ${propertyId}::uuid and j.service_type = 'vacation_rental_subscription'
      and j.status::text in ('unassigned','assigned','in-progress')
      and j.check_in_time >= (date_trunc('day', now() at time zone 'America/New_York') at time zone 'America/New_York')
    order by j.check_in_time limit 100`));
}

/** Cleaners a pay override can name: this unit's roster first, then other active, assignable cleaners. */
async function pickableCleaners(propertyId: string) {
  return list(await db.execute(sql`select c.id, c.full_name, c.hourly_rate_cents,
      exists(select 1 from property_cleaners pc where pc.property_id = ${propertyId}::uuid and pc.cleaner_id = c.id) on_roster
    from cleaners c
    where exists(select 1 from property_cleaners pc where pc.property_id = ${propertyId}::uuid and pc.cleaner_id = c.id)
       or (c.account_status::text = 'active' and c.eligible_for_assignments)
    order by on_roster desc, c.full_name limit 300`));
}

export async function previewPriceOverride(input: PriceOverrideInput) {
  const row = proposedRow(input);
  return pricePair(input.propertyId, input.jobId, input.jobId ? null : row.effectiveFrom, [row], []);
}

export async function createPriceOverride(actor: AdminActor, input: PriceOverrideInput, requestId: string) {
  const who = await resolveActor(actor);
  const preview = await previewPriceOverride(input);
  if (preview.after.refusal) throw new PortfolioError(preview.after.refusal, 409);
  try {
    return await db.transaction(async (tx) => {
      await lockRequest(tx, requestId);
      const [prior] = list(await tx.execute(sql`select id, property_id, job_id, component, amount_cents from price_overrides where request_id = ${requestId}`));
      if (prior) {
        sameRequest([prior.property_id, prior.job_id, prior.component, Number(prior.amount_cents)],
          [input.propertyId, input.jobId, input.component, input.amountCents]);
        return { id: String(prior.id), replayed: true, preview };
      }
      const [saved] = list(await tx.execute(sql`insert into price_overrides
          (scope, property_id, job_id, component, amount_cents, reason, effective_from, source, created_by, created_by_user_id, request_id)
        values (${input.jobId ? "job" : "property"}, ${input.propertyId}::uuid, ${input.jobId}::uuid, ${input.component},
          ${input.amountCents}, ${input.reason.trim()}, ${input.effectiveFrom ?? toEasternDateString(new Date())}::date, 'admin',
          ${who.actor}, ${who.userId}::uuid, ${requestId})
        returning id`));
      return { id: String(saved.id), replayed: false, preview };
    });
  } catch (error) { translate(error); }
}

async function revokeRow(table: "price_overrides" | "pay_overrides", actor: AdminActor, id: string, reason: string, requestId: string) {
  const who = await resolveActor(actor);
  try {
    return await db.transaction(async (tx) => {
      await lockRequest(tx, requestId);
      const t = sql.raw(table);
      const [prior] = list(await tx.execute(sql`select id from ${t} where revoke_request_id = ${requestId}`));
      if (prior) {
        if (String(prior.id) !== id) throw new PortfolioError("This request ID was used for something else.", 409);
        return { id, replayed: true };
      }
      const updated = list(await tx.execute(sql`update ${t} set revoked_at = clock_timestamp(), revoked_by = ${who.actor},
          revoke_reason = ${reason.trim()}, revoke_request_id = ${requestId}
        where id = ${id}::uuid returning id`));
      if (!updated.length) throw new PortfolioError("Override not found.", 404);
      return { id, replayed: false };
    });
  } catch (error) { translate(error); }
}

export const revokePriceOverride = (actor: AdminActor, id: string, reason: string, requestId: string) =>
  revokeRow("price_overrides", actor, id, reason, requestId);
export const revokePayOverride = (actor: AdminActor, id: string, reason: string, requestId: string) =>
  revokeRow("pay_overrides", actor, id, reason, requestId);

// ---------------------------------------------------------------- pay overrides

export type PayOverrideInput = {
  propertyId: string;
  jobId: string | null;
  cleanerId: string | null;
  amountCents: number;
  reason: string;
};


/** FR-A9.6 preview: engine pay vs override (per working cleaner), customer price,
 * estimated card fee and contribution, from the same functions that pay and charge. */
export async function previewPayOverride(input: PayOverrideInput) {
  const { unit, months } = await unitFor(input.propertyId);
  let rateCents = DEFAULT_HOURLY_RATE_CENTS;
  if (input.cleanerId) {
    const [c] = list(await db.execute(sql`select hourly_rate_cents from cleaners where id = ${input.cleanerId}::uuid`));
    if (!c) throw new PortfolioError("Choose an existing cleaner.", 400);
    if (Number(c.hourly_rate_cents) > 0) rateCents = Number(c.hourly_rate_cents);
  }
  let hours: number | null = null;
  let hoursBasis: "clean" | "unit_estimate" | null = input.jobId ? "clean" : null;
  let priceCents: number | null;
  let priceSource: string;
  // Working cleaners already on the clean, at their frozen rates (the rate the
  // assignment trigger compares against). None yet: one cleaner at the chosen rate.
  let workersOnJob: { cleanerId: string | null; rateCents: number }[] = [];
  if (input.jobId) {
    const job = await jobFor(input.propertyId, input.jobId);
    hours = Number(job.expectedHours ?? 0);
    const assigned = list(await db.execute(sql`select cleaner_id, frozen_hourly_rate_cents from jobs_to_cleaners
      where job_id = ${input.jobId}::uuid and role::text in ('primary','laundry_lead')`));
    workersOnJob = assigned.map((a) => ({ cleanerId: String(a.cleaner_id), rateCents: Number(a.frozen_hourly_rate_cents) || DEFAULT_HOURLY_RATE_CENTS }));
    const frozen = readRentalCharge(job.rentalCharge);
    if (frozen) { priceCents = frozen.chargeAmountCents; priceSource = "frozen receipt"; }
    else {
      const priced = await priceRentalJob({ property: unit, months: job.subscription?.durationMonths ?? months,
        snapshot: job.addonsSnapshot as RentalJobAddons | null, jobId: input.jobId, cleanStart: job.checkInTime, hasPromo: !!job.promoCodeId });
      priceCents = priced.resolved && !priced.refusal ? priced.resolved.amountCents : null;
      priceSource = "current price";
    }
  } else {
    const priced = await priceRentalQuote({ property: unit, months });
    priceCents = priced.resolved && !priced.refusal ? priced.resolved.amountCents : null;
    priceSource = "per-clean price today";
    // Whole unit: no clean to read hours from, so model a standard clean (no drain) with the
    // hours and team a new clean on this unit gets today (same calculation as job creation).
    const staffing = calculateJobStaffing({ bedCount: unit.bedCount, bathCount: unit.bathCount, sqFt: unit.sqFt,
      laundryType: unit.laundryType, hotTubServiceLevel: unit.hotTubServiceLevel,
      hotTubTimeAdditions: await loadHotTubTimeAdditions(), hotTubDeepClean: false });
    if (!staffing.requiresManualStaffing && staffing.teamSize) {
      hours = staffing.expectedHoursPerCleaner;
      hoursBasis = "unit_estimate";
      // The chosen cleaner (or any cleaner) plus teammates; a teammate is never "the chosen cleaner".
      workersOnJob = Array.from({ length: staffing.teamSize }, (_, i) => ({ cleanerId: i === 0 ? input.cleanerId : TEAMMATE, rateCents }));
    }
  }
  if (!workersOnJob.length) workersOnJob = [{ cleanerId: input.cleanerId, rateCents }];
  const pay = (override: number | null, rate: number) =>
    Math.round(computeCleanerPay({ expectedHours: hours ?? 0, hourlyRateCents: rate, role: "primary", payOverrideCents: override }).basePay * 100);
  const overrideCents = pay(input.amountCents, rateCents);
  // The override reaches every working cleaner, or only the chosen one.
  const rows = workersOnJob.map((w) => {
    const applies = !input.cleanerId || w.cleanerId === input.cleanerId || w.cleanerId === null;
    const engine = hours == null ? null : pay(null, w.rateCents);
    return { applies, engine, withOverride: applies ? overrideCents : engine };
  });
  const applied = rows.filter((r) => r.applies);
  const sum = (xs: (number | null)[]) => (xs.some((x) => x == null) ? null : (xs as number[]).reduce((a, b) => a + b, 0));
  const engineTotal = hours == null ? null : sum(rows.map((r) => r.engine));
  const overrideTotal = hours == null ? null : sum(rows.map((r) => r.withOverride));
  // Above engine pay for any cleaner it reaches needs a Super Admin, or the assignment
  // trigger does not apply it to that cleaner (0081 section 5).
  // A chosen cleaner not yet on the clean is checked at their own rate.
  const target = input.cleanerId && !workersOnJob.some((w) => w.cleanerId === input.cleanerId) && hours != null ? [pay(null, rateCents)] : [];
  const binding = [...applied.map((r) => r.engine as number), ...target];
  const engineCents = hours == null || !binding.length ? null : Math.min(...binding);
  const fee = priceCents == null ? null : estimatedStripeFeeCents(priceCents);
  const contribution = (total: number | null) => (priceCents == null || total == null || fee == null ? null : priceCents - fee - total);
  return {
    engineBasePayCents: engineCents, overrideBasePayCents: overrideCents, aboveEngine: engineCents == null || overrideCents > engineCents,
    needsSuperAdmin: !input.jobId || engineCents == null || overrideCents > engineCents,
    hourlyRateCents: rateCents, expectedHours: hours, hoursBasis, workingCleaners: workersOnJob.length,
    assignedRatesCents: workersOnJob.map((w) => w.rateCents), engineTotalCents: engineTotal, overrideTotalCents: overrideTotal,
    customerPriceCents: priceCents, customerPriceSource: priceSource, estimatedCardFeeCents: fee,
    contributionEngineCents: contribution(engineTotal), contributionOverrideCents: contribution(overrideTotal),
    note: "Bonuses (laundry, urgent) are added on top of either amount; a late arrival deducts from it. Customer price is unchanged by a pay override.",
  };
}

export async function listPayOverrides(propertyId: string) {
  await unitFor(propertyId);
  const overrides = list(await db.execute(sql`select o.id, o.scope, o.job_id, o.cleaner_id, c.full_name cleaner_name, o.amount_cents, o.reason,
      o.engine_pay_cents, o.approved_by, o.approver_role, o.created_at, o.revoked_at, o.revoked_by, o.revoke_reason,
      to_char(j.check_in_time at time zone 'America/New_York', 'YYYY-MM-DD') clean_day
    from pay_overrides o left join jobs j on j.id = o.job_id left join cleaners c on c.id = o.cleaner_id
    where o.property_id = ${propertyId}::uuid order by o.created_at desc limit 200`));
  return { overrides, cleaners: await pickableCleaners(propertyId) };
}

export async function createPayOverride(actor: AdminActor, input: PayOverrideInput, requestId: string) {
  const who = await resolveActor(actor);
  const preview = await previewPayOverride(input);
  if (preview.needsSuperAdmin && who.role !== "super_admin")
    throw new PortfolioError("Pay above the engine amount, or a pay override for a whole unit, needs a Super Admin.", 403);
  try {
    return await db.transaction(async (tx) => {
      await lockRequest(tx, requestId);
      const [prior] = list(await tx.execute(sql`select id, property_id, job_id, cleaner_id, amount_cents from pay_overrides where request_id = ${requestId}`));
      if (prior) {
        sameRequest([prior.property_id, prior.job_id, prior.cleaner_id, Number(prior.amount_cents)],
          [input.propertyId, input.jobId, input.cleanerId, input.amountCents]);
        return { id: String(prior.id), replayed: true, preview };
      }
      const [saved] = list(await tx.execute(sql`insert into pay_overrides
          (scope, property_id, job_id, cleaner_id, amount_cents, reason, approved_by, approved_by_user_id, request_id)
        values (${input.jobId ? "job" : "property"}, ${input.propertyId}::uuid, ${input.jobId}::uuid, ${input.cleanerId}::uuid,
          ${input.amountCents}, ${input.reason.trim()}, ${who.actor}, ${who.userId}::uuid, ${requestId})
        returning id`));
      return { id: String(saved.id), replayed: false, preview };
    });
  } catch (error) { translate(error); }
}

// ------------------------------------------------------ existing-override cutover

/** FR-A9.5 review: every rental unit still on the old all-in custom price. Read-only. */
export async function cutoverReview() {
  const units = list(await db.execute(sql`select p.id, p.address, p.unit_label, p.price_override_cents,
      (select count(*) from price_overrides o where o.property_id = p.id and o.source = 'cutover' and o.revoked_at is null) accepted
    from properties p where p.service_type = 'vacation_rental_subscription' and coalesce(p.price_override_cents, 0) > 0
    order by p.address limit 500`));
  const out = [];
  for (const u of units) {
    const legacyCents = Number(u.price_override_cents);
    const row: OverrideRow = { id: randomUUID(), scope: "property", jobId: null, component: "base", amountCents: legacyCents,
      effectiveFrom: toEasternDateString(new Date()), source: "cutover", revokedAt: null };
    let review: Record<string, unknown>;
    try {
      const { before, after } = await pricePair(String(u.id), null, null, [row], []);
      const oldCents = before.amountCents;
      const newCents = after.amountCents;
      const addOns = newCents == null ? null : newCents - legacyCents;
      review = { oldPerCleanCents: oldCents, newPerCleanCents: newCents, differenceCents: oldCents == null || newCents == null ? null : newCents - oldCents,
        addOnLines: after.lines.filter((l) => l.component !== "base"),
        keepTotalBaseCents: oldCents == null || addOns == null ? null : oldCents - addOns >= 0 ? oldCents - addOns : null,
        refusal: after.refusal };
    } catch (error) {
      review = { refusal: error instanceof Error ? error.message : "Unavailable" };
    }
    out.push({ propertyId: String(u.id), address: String(u.address), unitLabel: u.unit_label ?? null, legacyCents,
      acceptedCutovers: Number(u.accepted), earliestEffective: addDays(toEasternDateString(new Date()), 7), ...review });
  }
  return out;
}

/**
 * Accept or adjust one unit's cutover. Gated by the owner (2 Dec): no existing
 * customer's price changes until the client confirms in writing, so this needs a
 * Super Admin and the written-confirmation reference (both enforced in SQL), and the
 * new price takes effect no sooner than 7 days out. Frozen cleans keep their price.
 */
export async function acceptCutover(actor: AdminActor, input: { propertyId: string; baseCents: number; effectiveFrom: string;
  clientConfirmation: string; reason: string }, requestId: string) {
  const who = await resolveActor(actor);
  if (who.role !== "super_admin") throw new PortfolioError("Accepting a cutover needs a Super Admin.", 403);
  const [u] = list(await db.execute(sql`select p.price_override_cents, p.address, c.email, c.name from properties p
    left join customers c on c.id = p.customer_id where p.id = ${input.propertyId}::uuid`));
  if (!u || !(Number(u.price_override_cents) > 0)) throw new PortfolioError("This unit has no old custom price to convert.", 409);
  const legacy = Number(u.price_override_cents);
  let result: { id: string; replayed: boolean };
  try {
    result = await db.transaction(async (tx) => {
      await lockRequest(tx, requestId);
      const [prior] = list(await tx.execute(sql`select id, property_id, amount_cents, to_char(effective_from, 'YYYY-MM-DD') effective_from, source
        from price_overrides where request_id = ${requestId}`));
      if (prior) {
        sameRequest([prior.property_id, Number(prior.amount_cents), prior.effective_from, prior.source],
          [input.propertyId, input.baseCents, input.effectiveFrom, "cutover"]);
        return { id: String(prior.id), replayed: true };
      }
      const [saved] = list(await tx.execute(sql`insert into price_overrides
          (scope, property_id, job_id, component, amount_cents, reason, effective_from, source, client_confirmation, legacy_cents,
           created_by, created_by_user_id, request_id)
        values ('property', ${input.propertyId}::uuid, null, 'base', ${input.baseCents}, ${input.reason.trim()},
          ${input.effectiveFrom}::date, 'cutover', ${input.clientConfirmation.trim()}, ${legacy},
          ${who.actor}, ${who.userId}::uuid, ${requestId})
        returning id`));
      return { id: String(saved.id), replayed: false };
    });
  } catch (error) { translate(error); }
  if (!result.replayed && u.email) {
    try {
      // Today (old price still applies) and on the effective day (new price), from the price source.
      const now = (await pricePair(input.propertyId, null, null, [], [])).before.amountCents;
      const later = (await pricePair(input.propertyId, null, input.effectiveFrom, [], [])).before.amountCents;
      if (now != null && later != null)
        await sendPriceChangeNoticeEmail({ to: String(u.email), name: (u.name as string | null) ?? undefined, unit: String(u.address),
          effectiveFrom: input.effectiveFrom, oldPerClean: money(now), newPerClean: money(later) });
    } catch (error) { console.error("[cutover] customer notice failed:", error); }
  }
  return result;
}

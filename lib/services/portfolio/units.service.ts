import "server-only";
import { db } from "@/db";
import { customers, locationGroups, properties } from "@/db/schemas";
import { and, eq, sql } from "drizzle-orm";
import { geocodeAddressResult } from "@/lib/services/google-maps/geocoding";
import { preActiveStatus, unitReadiness, type ReadinessInput } from "@/lib/properties/readiness";
import { lockRequest, PortfolioError, priorRequest, writeAdminAudit, type PortfolioWriter } from "./audit";

/**
 * Phase 3B M1 units and location groups (PRD FR-A2.5-A2.8, FR-A2.12; D01.1b,
 * N-A1, N-A3, N-Q04, S23 §01). A unit is an ordinary `properties` row (B-D1).
 * Admin-only writes; customers read their own units through the existing scoped
 * property queries and never see `location_groups`.
 */
type Laundry = "in_unit" | "off_site" | "none";
type Cadence = "4_weeks" | "6_weeks" | "2_months" | "3_months" | "4_months";
type Entry = "smart_lock" | "lockbox" | "hidden_key" | "customer_present" | "front_desk" | "garage_code" | "gate_code" | "other";

export type UnitFacts = {
  bedCount?: number | null; bathCount?: number | null; sqFt?: number | null;
  laundryType?: Laundry | null; laundryLoads?: number | null;
  hasHotTub?: boolean; hotTubServiceLevel?: boolean; hotTubDrain?: boolean; hotTubDrainCadence?: Cadence | null;
  petsAllowed?: boolean; defaultCheckInTime?: string | null; defaultCheckOutTime?: string | null; iCalUrl?: string | null;
  entryMethod?: Entry | null; entryInstructions?: string | null; parkingInstructions?: string | null;
  /** Customer notes (0041); not a credential, but kept out of audit snapshots. */
  specialInstructions?: string | null;
};
export type UnitLabels = { buildingLabel?: string | null; unitLabel?: string | null; externalUnitId?: string | null; locationGroupId?: string | null };

const clean = (v: string | null | undefined) => (v === undefined ? undefined : v === null ? null : v.trim() || null);

/** Unique-index violations from 0076 become an actionable message (AC-04). */
function translateUniqueViolation(error: unknown): never {
  // Drizzle wraps the driver error ("Failed query: …"); the constraint name is on
  // the cause. Read the whole chain so the admin never sees raw SQL.
  const parts: string[] = [];
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++)
    parts.push(e instanceof Error ? e.message : String(e), String((e as { constraint_name?: string }).constraint_name ?? ""));
  const message = parts.join(" | ");
  if (/properties_group_unit_label|properties_customer_building_unit_label/.test(message))
    throw new PortfolioError("Another live unit already uses this unit number in the same building.", 409);
  if (/properties_customer_external_unit_id/.test(message))
    throw new PortfolioError("This customer already has a unit with that unit ID.", 409);
  if (/location_groups_live_address/.test(message))
    throw new PortfolioError("A location group already exists for this address.", 409);
  throw error;
}

/** HH:MM or HH:MM:SS → HH:MM:SS (the column format the checkout schema reads). */
function normalizeTime(t: string | null | undefined) {
  if (t === undefined || t === null) return t;
  const m = /^([0-1]?[0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9]))?$/.exec(t.trim());
  if (!m) throw new PortfolioError("Enter guest times as HH:MM.", 400);
  return `${m[1].padStart(2, "0")}:${m[2]}:${m[3] ?? "00"}`;
}

function factValues(f: UnitFacts) {
  return {
    ...(f.bedCount !== undefined ? { bedCount: f.bedCount } : {}),
    ...(f.bathCount !== undefined ? { bathCount: f.bathCount === null ? null : String(f.bathCount) } : {}),
    ...(f.sqFt !== undefined ? { sqFt: f.sqFt } : {}),
    ...(f.laundryType !== undefined ? { laundryType: f.laundryType } : {}),
    ...(f.laundryLoads !== undefined ? { laundryLoads: f.laundryLoads } : {}),
    ...(f.hasHotTub !== undefined ? { hasHotTub: f.hasHotTub } : {}),
    ...(f.hotTubServiceLevel !== undefined ? { hotTubServiceLevel: f.hotTubServiceLevel } : {}),
    ...(f.hotTubDrain !== undefined ? { hotTubDrain: f.hotTubDrain } : {}),
    ...(f.hotTubDrainCadence !== undefined ? { hotTubDrainCadence: f.hotTubDrainCadence } : {}),
    ...(f.petsAllowed !== undefined ? { petsAllowed: f.petsAllowed } : {}),
    ...(f.defaultCheckInTime !== undefined ? { defaultCheckInTime: normalizeTime(f.defaultCheckInTime) } : {}),
    ...(f.defaultCheckOutTime !== undefined ? { defaultCheckOutTime: normalizeTime(f.defaultCheckOutTime) } : {}),
    ...(f.iCalUrl !== undefined ? { iCalUrl: clean(f.iCalUrl) } : {}),
    ...(f.entryMethod !== undefined ? { entryMethod: f.entryMethod } : {}),
    ...(f.entryInstructions !== undefined ? { entryInstructions: clean(f.entryInstructions) } : {}),
    ...(f.parkingInstructions !== undefined ? { parkingInstructions: clean(f.parkingInstructions) } : {}),
    ...(f.specialInstructions !== undefined ? { specialInstructions: clean(f.specialInstructions) } : {}),
  };
}

/** Optional inputs for bulk callers (CSV import, FR-A3.4). */
export type UnitWriteOptions = {
  /** Already geocoded (once per distinct address); omit to geocode here. null = could not be verified. */
  coordinates?: { latitude: number; longitude: number } | null;
  /** Audit reason, e.g. the import batch and row. */
  reason?: string;
  /** B-D9 flag, set at creation (CSV column multi_platform_listing). */
  multiPlatformListing?: boolean;
};

/** Audit snapshot without credentials (DEC-017: entry instructions never leave the property row). */
function auditView(p: typeof properties.$inferSelect) {
  return { setupStatus: p.setupStatus, address: p.address, bedCount: p.bedCount, bathCount: p.bathCount, sqFt: p.sqFt,
    laundryType: p.laundryType, laundryLoads: p.laundryLoads, buildingLabel: p.buildingLabel, unitLabel: p.unitLabel,
    externalUnitId: p.externalUnitId, locationGroupId: p.locationGroupId, hasICal: !!p.iCalUrl, entryMethod: p.entryMethod,
    multiPlatformListing: p.multiPlatformListing };
}

/** FR-A2.6/A2.7: admin prepares a unit; missing facts leave it `needs_details`. */
export async function createUnit(customerId: string, input: { address: string } & UnitFacts & UnitLabels, actor: string, requestId: string, options: UnitWriteOptions = {}) {
  const address = input.address.trim();
  if (address.length < 5) throw new PortfolioError("Enter the unit's street address.", 400);
  const prior = await priorRequest(db, requestId);
  if (prior) {
    if (prior.entity !== "property" || prior.action !== "create_unit") throw new PortfolioError("This request ID was used for something else.", 409);
    return { propertyId: prior.entityId, created: false as const };
  }
  // Geocode outside the transaction (network). Unverifiable addresses stay
  // needs-details rather than being guessed.
  const coordinates = options.coordinates !== undefined ? options.coordinates : await geocodeAddressResult(address)
    .then((geocode) => (geocode.status === "ok" ? geocode.coordinates : null));
  try {
    return await db.transaction(async (tx) => {
      await lockRequest(tx, requestId);
      const replay = await priorRequest(tx, requestId);
      if (replay) return { propertyId: replay.entityId, created: false as const };
      const [owner] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId));
      if (!owner) throw new PortfolioError("Customer not found.", 404);
      if (input.locationGroupId) await assertLiveGroup(tx, input.locationGroupId);
      const values = {
        customerId, address, serviceType: "vacation_rental_subscription" as const,
        // No silent 16:00/09:00 column defaults: S23 §01 requires each unit's own
        // guest times, so an unentered time stays null and readiness reports it.
        defaultCheckInTime: null, defaultCheckOutTime: null,
        ...factValues(input),
        buildingLabel: clean(input.buildingLabel) ?? null, unitLabel: clean(input.unitLabel) ?? null,
        externalUnitId: clean(input.externalUnitId) ?? null, locationGroupId: input.locationGroupId ?? null,
        ...(options.multiPlatformListing !== undefined ? { multiPlatformListing: options.multiPlatformListing } : {}),
        ...(coordinates ? { latitude: String(coordinates.latitude), longitude: String(coordinates.longitude), geocodedAt: new Date() } : {}),
      };
      const status = preActiveStatus(readinessInputOf(values));
      const [created] = await tx.insert(properties).values({ ...values, setupStatus: status }).returning();
      await writeAdminAudit(tx, { actor, entity: "property", entityId: created.id, action: "create_unit", requestId,
        reason: options.reason ?? null, before: null, after: auditView(created) });
      return { propertyId: created.id, created: true as const, setupStatus: status };
    });
  } catch (error) { translateUniqueViolation(error); }
}

/**
 * Edit a unit before it is live (facts + labels), or only the labels/group of a
 * live unit. Live facts keep going through the existing property edit flow, which
 * propagates schedule changes to issued jobs.
 */
export async function updateUnit(propertyId: string, patch: UnitFacts & UnitLabels, actor: string, requestId: string, options: Pick<UnitWriteOptions, "reason"> = {}) {
  if (await priorRequest(db, requestId)) return { replay: true as const };
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(properties).where(eq(properties.id, propertyId)).for("update");
      if (!current) throw new PortfolioError("Unit not found.", 404);
      const live = current.setupStatus === "active" || current.setupStatus === "archived";
      const facts = factValues(patch);
      if (live && Object.keys(facts).length) throw new PortfolioError("Edit a live unit's details from its property page so scheduled cleans update correctly.", 409);
      if (current.setupStatus === "archived") throw new PortfolioError("Archived units cannot be changed.", 409);
      if (patch.locationGroupId) await assertLiveGroup(tx, patch.locationGroupId);
      const labels = {
        ...(patch.buildingLabel !== undefined ? { buildingLabel: clean(patch.buildingLabel) } : {}),
        ...(patch.unitLabel !== undefined ? { unitLabel: clean(patch.unitLabel) } : {}),
        ...(patch.externalUnitId !== undefined ? { externalUnitId: clean(patch.externalUnitId) } : {}),
        ...(patch.locationGroupId !== undefined ? { locationGroupId: patch.locationGroupId } : {}),
      };
      const next = { ...current, ...facts, ...labels };
      const setupStatus = live ? current.setupStatus : preActiveStatus(readinessInputOf(next));
      const [updated] = await tx.update(properties).set({ ...facts, ...labels, setupStatus, updatedAt: new Date() })
        .where(eq(properties.id, propertyId)).returning();
      await writeAdminAudit(tx, { actor, entity: "property", entityId: propertyId, action: "update_unit", requestId,
        reason: options.reason ?? null, before: auditView(current), after: auditView(updated) });
      return { replay: false as const, setupStatus };
    });
  } catch (error) { translateUniqueViolation(error); }
}

/** Called after the shared property edit route saves a pre-live unit, so the
 * readiness status follows the facts the customer or admin just entered. */
export async function refreshPreActiveStatus(writer: PortfolioWriter, propertyId: string) {
  const [p] = await writer.select().from(properties).where(eq(properties.id, propertyId));
  if (!p || !["draft", "needs_details", "ready"].includes(p.setupStatus)) return p?.setupStatus ?? null;
  const status = preActiveStatus(readinessInputOf(p));
  if (status !== p.setupStatus) await writer.update(properties).set({ setupStatus: status, updatedAt: new Date() }).where(eq(properties.id, propertyId));
  return status;
}

export function readinessOf(p: Partial<typeof properties.$inferSelect> & Record<string, unknown>) {
  return unitReadiness(readinessInputOf(p));
}
export function readinessInputOf(p: Partial<typeof properties.$inferSelect> & Record<string, unknown>): ReadinessInput {
  return ({
    serviceType: (p.serviceType as string) ?? "vacation_rental_subscription", bedCount: (p.bedCount as number) ?? null,
    bathCount: (p.bathCount as string) ?? null, sqFt: (p.sqFt as number) ?? null, laundryType: (p.laundryType as string) ?? null,
    laundryLoads: (p.laundryLoads as number) ?? null, hasHotTub: !!p.hasHotTub, hotTubServiceLevel: !!p.hotTubServiceLevel,
    hotTubDrain: !!p.hotTubDrain, hotTubDrainCadence: (p.hotTubDrainCadence as string) ?? null,
    defaultCheckInTime: (p.defaultCheckInTime as string) ?? null, defaultCheckOutTime: (p.defaultCheckOutTime as string) ?? null,
    latitude: (p.latitude as string) ?? null, longitude: (p.longitude as string) ?? null,
    iCalUrl: (p.iCalUrl as string) ?? null, entryMethod: (p.entryMethod as string) ?? null,
  });
}

async function assertLiveGroup(writer: PortfolioWriter, id: string) {
  const [g] = await writer.select({ id: locationGroups.id, archivedAt: locationGroups.archivedAt }).from(locationGroups).where(eq(locationGroups.id, id));
  if (!g || g.archivedAt) throw new PortfolioError("Location group not found.", 404);
}

export function normalizeAddress(address: string) {
  return address.toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
}

/** FR-A2.5: admin-owned group. Verification is a separate, audited step. */
export async function createLocationGroup(input: { name: string; address: string }, actor: string, requestId: string) {
  const name = input.name.trim(), address = input.address.trim();
  if (!name || address.length < 5) throw new PortfolioError("Enter a group name and address.", 400);
  const prior = await priorRequest(db, requestId);
  if (prior) return { groupId: prior.entityId, created: false as const };
  const geocode = await geocodeAddressResult(address);
  try {
    return await db.transaction(async (tx) => {
      const [g] = await tx.insert(locationGroups).values({ name, address, normalizedAddress: normalizeAddress(address), createdBy: actor,
        ...(geocode.status === "ok" ? { latitude: String(geocode.coordinates.latitude), longitude: String(geocode.coordinates.longitude) } : {}) }).returning();
      await writeAdminAudit(tx, { actor, entity: "location_group", entityId: g.id, action: "create_group", requestId, before: null, after: { name, address } });
      return { groupId: g.id, created: true as const };
    });
  } catch (error) { translateUniqueViolation(error); }
}

export async function verifyLocationGroup(groupId: string, actor: string, reason: string, requestId: string) {
  if (reason.trim().length < 5) throw new PortfolioError("Say how the building was verified.", 400);
  if (await priorRequest(db, requestId)) return { replay: true as const };
  return db.transaction(async (tx) => {
    const [g] = await tx.select().from(locationGroups).where(eq(locationGroups.id, groupId)).for("update");
    if (!g || g.archivedAt) throw new PortfolioError("Location group not found.", 404);
    if (g.verifiedAt) return { replay: false as const, alreadyVerified: true };
    const now = new Date();
    await tx.update(locationGroups).set({ verifiedAt: now, verifiedBy: actor, updatedAt: now }).where(eq(locationGroups.id, groupId));
    await writeAdminAudit(tx, { actor, entity: "location_group", entityId: groupId, action: "verify_group", reason: reason.trim(), requestId,
      before: { verifiedAt: null }, after: { verifiedAt: now.toISOString(), verifiedBy: actor } });
    return { replay: false as const, alreadyVerified: false };
  });
}

/** FR-A2.12: counts are derived from rows, never stored. */
export async function portfolioOverview(customerId: string) {
  const units = await db.select({
    id: properties.id, address: properties.address, buildingLabel: properties.buildingLabel, unitLabel: properties.unitLabel,
    externalUnitId: properties.externalUnitId, setupStatus: properties.setupStatus, serviceType: properties.serviceType,
  }).from(properties).where(and(eq(properties.customerId, customerId), sql`${properties.serviceType} = 'vacation_rental_subscription'`))
    .orderBy(properties.buildingLabel, properties.unitLabel, properties.address);
  const byBuilding = new Map<string, typeof units>();
  for (const u of units) {
    const key = u.buildingLabel ?? "";
    byBuilding.set(key, [...(byBuilding.get(key) ?? []), u]);
  }
  return { unitCount: units.length, buildings: [...byBuilding].map(([buildingLabel, list]) => ({ buildingLabel: buildingLabel || null, unitCount: list.length, units: list })) };
}

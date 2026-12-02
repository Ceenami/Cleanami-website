import "server-only";
import { db } from "@/db";
import { calendarFeeds, customers, properties } from "@/db/schemas";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { readinessOf } from "./units.service";
import { activationOptions } from "./activation.service";
import { PortfolioError } from "./audit";

/**
 * Portfolio read models (FR-A2.4, FR-A2.8, FR-A2.12). Counts are derived from rows.
 * The customer view carries no location-group data and no entry credentials
 * (DEC-017); the admin view adds the group id and audit-relevant status fields.
 */
async function unitsOf(customerId: string) {
  return db.select().from(properties)
    .where(and(eq(properties.customerId, customerId), eq(properties.serviceType, "vacation_rental_subscription")))
    .orderBy(asc(properties.buildingLabel), asc(properties.unitLabel), asc(properties.address));
}

/** 3B M2 (N-B5): units whose active calendar is failing show "Sync Error". */
async function failingUnits(ids: string[]) {
  if (!ids.length) return new Set<string>();
  const list = await db.select({ propertyId: calendarFeeds.propertyId }).from(calendarFeeds)
    .where(and(inArray(calendarFeeds.propertyId, ids), eq(calendarFeeds.state, "active"), gt(calendarFeeds.consecutiveFailures, 0)));
  return new Set(list.map((f) => f.propertyId));
}

export async function customerPortfolio(customerId: string) {
  const units = await unitsOf(customerId);
  const failing = await failingUnits(units.map((u) => u.id));
  const activation = await activationOptions(customerId);
  const activatable = new Set(activation.units.map((u) => u.id));
  const list = units.map((u) => ({
    id: u.id, address: u.address, buildingLabel: u.buildingLabel, unitLabel: u.unitLabel,
    setupStatus: u.setupStatus, missing: u.setupStatus === "archived" ? [] : readinessOf(u).missing, canActivate: activatable.has(u.id),
    syncError: failing.has(u.id),
  }));
  return { unitCount: list.filter((u) => u.setupStatus !== "archived").length, activationKind: activation.kind, buildings: group(list) };
}

export async function adminPortfolio(customerId: string) {
  const [c] = await db.select({ id: customers.id, name: customers.name, email: customers.email, phone: customers.phone,
    accountStatus: customers.accountStatus, invitedAt: customers.invitedAt, activatedAt: customers.activatedAt }).from(customers).where(eq(customers.id, customerId));
  if (!c) throw new PortfolioError("Customer not found.", 404);
  const units = await unitsOf(customerId);
  const failing = await failingUnits(units.map((u) => u.id));
  const list = units.map((u) => ({
    id: u.id, address: u.address, buildingLabel: u.buildingLabel, unitLabel: u.unitLabel, externalUnitId: u.externalUnitId,
    syncError: failing.has(u.id),
    locationGroupId: u.locationGroupId, setupStatus: u.setupStatus, archivedAt: u.archivedAt,
    missing: u.setupStatus === "archived" ? [] : readinessOf(u).missing,
  }));
  return { customer: c, unitCount: list.filter((u) => u.setupStatus !== "archived").length, buildings: group(list) };
}

function group<T extends { buildingLabel: string | null }>(list: T[]) {
  const map = new Map<string, T[]>();
  for (const u of list) map.set(u.buildingLabel ?? "", [...(map.get(u.buildingLabel ?? "") ?? []), u]);
  return [...map].map(([label, units]) => ({ buildingLabel: label || null, unitCount: units.length, units }));
}

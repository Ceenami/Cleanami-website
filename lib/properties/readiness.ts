import { isPointInServiceArea } from "@/lib/google-maps/serviceArea/index.ts";

/**
 * FR-A2.7 unit readiness (S23 §01 "Unit-specific required data"; N-A3 "Missing
 * required fields may remain Draft / Needs Details but block live activation").
 * Pure, so the admin/customer screens and the server agree on the same list.
 * Activation uses the existing rental checkout, which only accepts whole-number
 * bedrooms and bathrooms, so a fractional bathroom count is reported here rather
 * than failing at payment.
 */
export type ReadinessInput = {
  serviceType: string | null;
  bedCount: number | null;
  bathCount: string | number | null;
  sqFt: number | null;
  laundryType: string | null;
  laundryLoads: number | null;
  hasHotTub: boolean;
  hotTubServiceLevel: boolean;
  hotTubDrain: boolean;
  hotTubDrainCadence: string | null;
  defaultCheckInTime: string | null;
  defaultCheckOutTime: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  iCalUrl: string | null;
  entryMethod: string | null;
};

export function unitReadiness(p: ReadinessInput): { ready: boolean; missing: string[] } {
  const missing: string[] = [];
  const baths = p.bathCount === null ? null : Number(p.bathCount);
  if (!p.bedCount || p.bedCount < 1) missing.push("bedrooms");
  if (baths === null || !Number.isFinite(baths) || baths < 1) missing.push("bathrooms");
  else if (p.serviceType !== "residential_one_time" && !Number.isInteger(baths)) missing.push("whole-number bathrooms");
  if (!p.sqFt || p.sqFt <= 0) missing.push("square footage");
  if (!p.laundryType) missing.push("laundry type");
  else if ((p.laundryType === "in_unit" || p.laundryType === "off_site") && !(p.laundryLoads && p.laundryLoads >= 1)) missing.push("laundry loads");
  if (p.hasHotTub && p.hotTubDrain && !p.hotTubDrainCadence) missing.push("hot tub drain cadence");
  if (!p.defaultCheckInTime) missing.push("guest check-in time");
  if (!p.defaultCheckOutTime) missing.push("guest check-out time");
  const lat = p.latitude === null ? NaN : Number(p.latitude), lng = p.longitude === null ? NaN : Number(p.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) missing.push("verified address location");
  else if (!isPointInServiceArea(lat, lng)) missing.push("address inside the service area");
  if (p.serviceType !== "residential_one_time" && !p.iCalUrl) missing.push("calendar (iCal) link");
  if (!p.entryMethod) missing.push("entry method");
  return { ready: missing.length === 0, missing };
}

/** Setup status for a unit that is not live yet: complete → ready, else needs details. */
export function preActiveStatus(p: ReadinessInput): "ready" | "needs_details" {
  return unitReadiness(p).ready ? "ready" : "needs_details";
}

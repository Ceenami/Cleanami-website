import { z } from "zod";

/** Shared request shapes for unit routes (admin prepares units; FR-A2.6/A2.7). */
const time = z.string().regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/).transform((t) => (t.length === 5 ? `${t}:00` : t));
export const unitFactsSchema = z.object({
  bedCount: z.number().int().min(1).max(20).nullable().optional(),
  bathCount: z.number().min(1).max(20).nullable().optional(),
  sqFt: z.number().int().positive().max(20000).nullable().optional(),
  laundryType: z.enum(["in_unit", "off_site", "none"]).nullable().optional(),
  laundryLoads: z.number().int().min(1).max(20).nullable().optional(),
  hasHotTub: z.boolean().optional(),
  hotTubServiceLevel: z.boolean().optional(),
  hotTubDrain: z.boolean().optional(),
  hotTubDrainCadence: z.enum(["4_weeks", "6_weeks", "2_months", "3_months", "4_months"]).nullable().optional(),
  petsAllowed: z.boolean().optional(),
  defaultCheckInTime: time.nullable().optional(),
  defaultCheckOutTime: time.nullable().optional(),
  iCalUrl: z.string().trim().url().startsWith("https://").max(2000).nullable().optional(),
  entryMethod: z.enum(["smart_lock", "lockbox", "hidden_key", "customer_present", "front_desk", "garage_code", "gate_code", "other"]).nullable().optional(),
  entryInstructions: z.string().trim().max(2000).nullable().optional(),
  parkingInstructions: z.string().trim().max(2000).nullable().optional(),
});
export const unitLabelsSchema = z.object({
  buildingLabel: z.string().trim().max(120).nullable().optional(),
  unitLabel: z.string().trim().max(60).nullable().optional(),
  externalUnitId: z.string().trim().max(120).nullable().optional(),
  locationGroupId: z.string().uuid().nullable().optional(),
});

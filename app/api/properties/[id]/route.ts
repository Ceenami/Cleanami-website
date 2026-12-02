import { db } from "@/db";
import { refreshPreActiveStatus } from "@/lib/services/portfolio/units.service";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { deleteProperty, updateProperty } from "@/lib/queries/properties";
import { ScheduleUpdateError } from "@/lib/services/property-schedule";
import { deletePropertyParamsSchema } from "@/lib/validations/customer-record";
import {
  MAX_GEOFENCE_RADIUS_METERS,
  MIN_GEOFENCE_RADIUS_METERS,
} from "@/lib/constants/geofence";
import { serviceAreaErrorCode } from "@/lib/services/google-maps/service-area-guard";
import {
  LAUNDRY_LOADS_REQUIRED_MESSAGE,
  laundryLoadsMissing,
} from "@/lib/validations/laundry-loads";

// Accept HH:MM or HH:MM:SS (some browsers' <input type="time"> omit seconds);
// normalized to HH:MM:SS before storage so the column format stays consistent.
const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/;
const normalizeTime = (t: string) => {
  const [hours, minutes, seconds = "00"] = t.split(":");
  return `${hours.padStart(2, "0")}:${minutes}:${seconds}`;
};

const updatePropertySchema = z
  .object({
    address: z.string().min(5).optional(),
    sqFt: z.number().int().positive().nullable().optional(),
    bedCount: z.number().int().min(1).optional(),
    // numeric column: accept a number and coerce to the string Drizzle expects
    bathCount: z
      .number()
      .min(0.5)
      .transform((n) => n.toString())
      .optional(),
    hasHotTub: z.boolean().optional(),
    laundryType: z.enum(["in_unit", "off_site", "none"]).optional(),
    // min(1), not min(0): zero loads on a laundry property under-charges the
    // same way a blank does. Note this schema can only catch the case where
    // BOTH fields are present — a patch that changes only `laundryType` is
    // caught by `updateProperty`, which sees the merged row.
    laundryLoads: z.number().int().min(1).nullable().optional(),
    hotTubServiceLevel: z.boolean().optional(),
    hotTubDrain: z.boolean().optional(),
    hotTubDrainCadence: z
      .enum(["4_weeks", "6_weeks", "2_months", "3_months", "4_months"])
      .nullable()
      .optional(),
    iCalUrl: z.string().url().nullable().optional(),
    defaultCheckInTime: z.string().regex(timeRegex).transform(normalizeTime).optional(),
    defaultCheckOutTime: z.string().regex(timeRegex).transform(normalizeTime).optional(),
    // Admin price override in cents; 0 or null clears it (task 1.9).
    priceOverrideCents: z.number().int().min(0).nullable().optional(),
    /**
     * Per-property check-in fence in metres; null restores the system default.
     * Bounded here as well as by the DB CHECK because this is a payout control —
     * an unbounded radius silently removes the proof that the cleaner was ever
     * at the property.
     */
    geofenceRadiusMeters: z
      .number()
      .int()
      .min(MIN_GEOFENCE_RADIUS_METERS)
      .max(MAX_GEOFENCE_RADIUS_METERS)
      .nullable()
      .optional(),
    /**
     * Deliberate retry after the server refused an out-of-area address. This
     * route is already admin-gated by `getAdminAuth`, so the flag is inherently
     * admin-only here.
     */
    confirmOutOfServiceArea: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      // Only meaningful when both arrive together; the merged-state check in
      // `updateProperty` covers the partial cases.
      data.laundryType === undefined ||
      data.laundryLoads === undefined ||
      !laundryLoadsMissing({
        laundryType: data.laundryType,
        laundryLoads: data.laundryLoads,
      }),
    { message: LAUNDRY_LOADS_REQUIRED_MESSAGE, path: ["laundryLoads"] }
  );

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { isAdmin, userId, error } = await getAdminAuth(request);
  if (!isAdmin) {
    return NextResponse.json({ error: error ?? "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await params;
    const idParsed = deletePropertyParamsSchema.safeParse({ propertyId: id });
    if (!idParsed.success) {
      return NextResponse.json(
        { error: "Invalid property id." },
        { status: 400 }
      );
    }

    const body = await request.json().catch(() => null);
    const parsed = updatePropertySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid property fields.", issues: parsed.error.issues },
        { status: 400 }
      );
    }

    const { confirmOutOfServiceArea, ...fields } = parsed.data;
    const result = await updateProperty(idParsed.data.propertyId, fields, {
      allowOutOfServiceArea: confirmOutOfServiceArea === true,
      actor: userId ?? "admin",
    });
    // 3B M1: a unit that is not live yet follows its facts (needs details ↔ ready).
    const setupStatus = await refreshPreActiveStatus(db, idParsed.data.propertyId);
    return NextResponse.json({ success: true, ...result, setupStatus });
  } catch (err) {
    if (err instanceof ScheduleUpdateError) {
      return NextResponse.json(
        { error: err.message, code: "SCHEDULE_UPDATE_BLOCKED" },
        { status: err.status }
      );
    }
    console.error("[PATCH /api/properties/[id]]", err);
    const message =
      err instanceof Error ? err.message : "Failed to update property";
    const status = message.includes("not found") ? 404 : 400;
    const code = serviceAreaErrorCode(err);
    return NextResponse.json(
      { error: message, ...(code ? { code } : {}) },
      { status }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { isAdmin, error } = await getAdminAuth(request);
  if (!isAdmin) {
    return NextResponse.json({ error: error ?? "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await params;
    const parsed = deletePropertyParamsSchema.safeParse({ propertyId: id });

    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            "This property record looks invalid. Refresh the page and try again.",
          code: "INVALID_PROPERTY",
        },
        { status: 400 }
      );
    }

    const result = await deleteProperty(parsed.data.propertyId);
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("[DELETE /api/properties/[id]]", err);
    const message =
      err instanceof Error ? err.message : "Failed to delete property";
    const status = message.includes("not found") ? 404 : 400;
    return NextResponse.json({ error: message, code: "DELETE_BLOCKED" }, { status });
  }
}

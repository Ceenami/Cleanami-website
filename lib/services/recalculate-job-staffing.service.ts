import "server-only";
import { requireServiceableProperty } from "@/lib/properties/serviceable";
import { getExecutionContract } from "./job-execution-contract";

import { db } from "@/db";
import { jobs } from "@/db/schemas";
import { buildJobStaffingUpdate } from "@/lib/pricing/apply-job-staffing";
import { loadHotTubTimeAdditions } from "@/lib/pricing/hot-tub-time";
import { and, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";

export type RecalculateScope = "future_open" | "all_non_canceled";

/**
 * Re-apply v12 staffing logic to existing jobs.
 * - future_open: upcoming jobs still in the assignment pipeline (default)
 * - all_non_canceled: every non-canceled job with a property (one-time backfill)
 */
export async function recalculateJobStaffing(options?: {
  propertyId?: string;
  jobIds?: string[];
  scope?: RecalculateScope;
}): Promise<{ updated: number; scope: RecalculateScope }> {
  const scope = options?.scope ?? "all_non_canceled";
  const now = new Date();

  const conditions = [isNotNull(jobs.propertyId), ne(jobs.status, "canceled")];

  if (scope === "future_open") {
    conditions.push(
      inArray(jobs.status, [
        "unassigned",
        "assigned",
        "in-progress",
        "awaiting_capture",
        "completed_pending_evidence",
      ]),
      isNotNull(jobs.checkInTime),
      gte(jobs.checkInTime, now),
    );
  }

  if (options?.propertyId) {
    conditions.push(eq(jobs.propertyId, options.propertyId));
  }

  const rows = await db.query.jobs.findMany({
    where: and(...conditions),
    with: {
      property: true,
      subscription: true,
    },
  });

  const targetRows = options?.jobIds?.length
    ? rows.filter((row) => options.jobIds!.includes(row.id))
    : rows;

  // Loaded once for the whole batch rather than per job.
  const hotTubTimeAdditions = await loadHotTubTimeAdditions();

  let updated = 0;

  for (const row of targetRows) {
    if (await getExecutionContract(row.id)) continue;
    // Residential terms are issued once (including legacy prepaid terms).
    // This rental recalculation path cannot rewrite residential history.
    if (row.serviceType === "residential_one_time") continue;
    if (!row.property) continue;
    const property = requireServiceableProperty(row.property);

    const checkInTime = row.checkInTime ?? row.createdAt;

    const update = buildJobStaffingUpdate({
      property: {
        bedCount: property.bedCount,
        bathCount: property.bathCount,
        sqFt: property.sqFt,
        laundryType: property.laundryType,
        hotTubServiceLevel: property.hotTubServiceLevel,
        hotTubDrainCadence: property.hotTubDrainCadence,
        petsAllowed: property.petsAllowed,
      },
      checkInTime,
      // Keep the job's own drain due-ness: recalculation is not a re-scheduling (M3).
      drainDue: (row.addonsSnapshot as { hotTubServiceLevel?: string } | null)?.hotTubServiceLevel === "deep_clean",
      existingSnapshot: row.addonsSnapshot as Record<string, unknown> | null,
      hotTubTimeAdditions,
    });

    await db
      .update(jobs)
      .set({
        expectedHours: update.expectedHours,
        addonsSnapshot: update.addonsSnapshot,
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, row.id));

    updated += 1;
  }

  return { updated, scope };
}

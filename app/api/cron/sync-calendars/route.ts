import { db } from "@/db";
import { subscriptions } from "@/db/schemas/subscriptions.schema";
import { eq } from "drizzle-orm";
import { ICalService } from "@/lib/services/iCal/ical.service";
import { assertCronAuth } from "@/lib/auth/cron-auth";

export async function GET(request: Request) {
  const unauthorized = assertCronAuth(request);
  if (unauthorized) return unauthorized;

  // 3B M2: one reconcile pass per unit (PRD §8.4). The old detector, which
  // archived and deleted jobs whose composite UID was missing (T-08), is gone.
  console.log("Starting automated calendar sync for all active subscriptions");

  try {
    const activeSubscriptions = await db.query.subscriptions.findMany({
      where: eq(subscriptions.status, "active"),
      with: {
        property: true,
      },
    });

    console.log(
      `Found ${activeSubscriptions.length} active subscriptions to sync`
    );

    const icalService = new ICalService(db);
    const results = {
      total: activeSubscriptions.length,
      successful: 0,
      failed: 0,
      skipped: 0,
      errors: [] as Array<{ subscriptionId: string; error: string }>,
    };

    for (const subscription of activeSubscriptions) {
      try {
        if (!subscription.property?.iCalUrl) {
          console.log(`Skipping subscription ${subscription.id} - no iCal URL`);
          results.skipped++;
          continue;
        }

        console.log(`Syncing calendar for subscription ${subscription.id}`);

        const result = await icalService.syncCalendar({
          subscriptionId: subscription.id,
        });

        if (result.success) {
          results.successful++;
          console.log(
            `✓ Synced subscription ${subscription.id}: ${result.message}`
          );

          // Bookings that could not become jobs are skipped so the rest of the
          // feed still syncs, but the subscription stays flagged for review.
          const issues = "issues" in result ? result.issues ?? [] : [];
          for (const issue of issues) {
            results.errors.push({
              subscriptionId: subscription.id,
              error: `${issue.event}: ${issue.error}`,
            });
          }

          await db
            .update(subscriptions)
            .set({
              iCalSyncFailed: issues.length > 0,
              lastSyncAttempt: new Date(),
            })
            .where(eq(subscriptions.id, subscription.id));
        } else {
          results.failed++;
          results.errors.push({
            subscriptionId: subscription.id,
            error: result.message || "Unknown error",
          });
          console.error(
            `✗ Failed to sync subscription ${subscription.id}: ${result.message}`
          );

          await db
            .update(subscriptions)
            .set({
              iCalSyncFailed: true,
              lastSyncAttempt: new Date(),
            })
            .where(eq(subscriptions.id, subscription.id));
        }
      } catch (error) {
        results.failed++;
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        results.errors.push({
          subscriptionId: subscription.id,
          error: errorMessage,
        });
        console.error(
          `✗ Exception syncing subscription ${subscription.id}:`,
          error
        );

        await db
          .update(subscriptions)
          .set({
            iCalSyncFailed: true,
            lastSyncAttempt: new Date(),
          })
          .where(eq(subscriptions.id, subscription.id));
      }
    }

    console.log("Sync completed:", results);

    // FR-A5.3/A5.4: notices for reviews not yet announced (incl. the 0079 backfill)
    // and the T-72/T-24 admin alerts (M2-Q6). Best-effort; never blocks the run.
    try {
      const { alertUpcomingDiscrepancies, notifyPendingDiscrepancies } = await import(
        "@/lib/services/calendar/discrepancy.service"
      );
      const announced = await notifyPendingDiscrepancies();
      const alerted = await alertUpcomingDiscrepancies();
      console.log(`✓ Calendar reviews: ${announced} announced, ${alerted} deadline alerts`);
    } catch (reviewError) {
      console.error("Calendar review notices error:", reviewError);
    }

    // 3B M3 FR-A10.4: overdue hot-tub drains (one admin alert per transition).
    try {
      const { checkOverdueDrains } = await import("@/lib/services/pricing/drain-overdue.service");
      const drains = await checkOverdueDrains();
      console.log(`✓ Drain cadence: ${drains.checked} units, ${drains.flagged} newly overdue, ${drains.cleared} cleared`);
    } catch (drainError) {
      console.error("Drain overdue check error:", drainError);
    }

    // After the sync completes, run the in-repo assignment engine (replaces the
    // former Supabase `job-assignment-engine` edge function).
    try {
      console.log("=== JOB ASSIGNMENT ENGINE ===");
      const { runAssignmentEngine } = await import(
        "@/lib/services/assignment/assignment-engine.service"
      );
      const assignmentResult = await runAssignmentEngine();
      console.log(
        `✓ Job assignment completed: ${assignmentResult.assigned} assigned, ${assignmentResult.skipped} skipped, ${assignmentResult.errors.length} errors`
      );
    } catch (assignmentError) {
      console.error("Job assignment error:", assignmentError);
    }

    console.log("=== JOB RECONCILIATION (stale active jobs) ===");
    try {
      const { reconcileStaleJobs } = await import(
        "@/lib/services/job-reconciliation.service"
      );
      const reconciliation = await reconcileStaleJobs();
      console.log("✓ Job reconciliation:", reconciliation);
    } catch (reconcileError) {
      console.error("Job reconciliation error:", reconcileError);
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Synced ${results.successful} of ${results.total} calendars (${results.skipped} skipped)`,
        results,
        timestamp: new Date().toISOString(),
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Fatal error in cron job:", error);
    return new Response(
      JSON.stringify({
        success: false,
        error: "Fatal error during sync",
        message: error instanceof Error ? error.message : "Unknown error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
}

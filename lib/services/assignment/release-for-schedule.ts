import "server-only";

import { eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { assignmentRuns, jobs, jobsToCleaners } from "@/db/schemas";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Release one not-started job from its cleaners because its new time no longer fits them
 * (PRD §8.4.4, FR-A7.6, N-C4): revoke its open offers, unassign it, remove its assignment rows
 * (planned windows go with them) and record who was released and why. Only this job is touched;
 * the cleaners' other jobs stay as they are. The engine re-offers it on its next run.
 *
 * Runs inside the caller's transaction, before the caller applies the new time.
 */
export async function releaseJobForSchedule(
  tx: Tx,
  input: {
    jobId: string;
    status: string | null;
    assignments: Array<{ cleanerId: string; role: string }>;
    actor: string;
    /** `assignment_offers.reason` for the revoked offers. */
    offerReason: string;
    /** `assignment_runs.reason`. */
    runReason: string;
    /** Candidate `source` label in the run record. */
    source: string;
    /** Short machine reason recorded per cleaner. */
    short: string;
    context: Record<string, unknown>;
  },
): Promise<void> {
  await tx.execute(sql`update assignment_offers set state='revoked',revoked_at=clock_timestamp(),reason=${input.offerReason}
    where job_id=${input.jobId}::uuid and state in ('pending','accepted')`);
  if (input.status === "assigned")
    await tx.update(jobs).set({ status: "unassigned", updatedAt: new Date() }).where(eq(jobs.id, input.jobId));
  await tx.delete(jobsToCleaners).where(eq(jobsToCleaners.jobId, input.jobId));
  await tx.insert(assignmentRuns).values({
    jobId: input.jobId,
    outcome: "released",
    reason: input.runReason,
    actorId: input.actor,
    candidates: input.assignments.map((a) => ({
      cleanerId: a.cleanerId,
      source: input.source,
      reasons: [input.short],
      selectedRole: a.role,
    })),
    context: input.context,
  });
}

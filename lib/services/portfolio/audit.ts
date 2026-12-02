import "server-only";
import { db } from "@/db";
import { adminAuditLog, type AdminAuditEntry } from "@/db/schemas";
import { eq, sql } from "drizzle-orm";

export type PortfolioWriter = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Thrown for refusals the admin or customer can act on; `status` is the HTTP code. */
export class PortfolioError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
    this.name = "PortfolioError";
  }
}

/**
 * Append-only audit (0076 `admin_audit_log`, AF-09). `requestId` makes a retried
 * request a no-op: the second insert finds the first and changes nothing.
 */
export async function writeAdminAudit(writer: PortfolioWriter, entry: AdminAuditEntry) {
  await writer.insert(adminAuditLog).values(entry).onConflictDoNothing({ target: adminAuditLog.requestId });
}

/** Serialize concurrent requests with the same ID (double click, client retry) for
 * the rest of the transaction, so the replay check below sees the first one's row. */
export async function lockRequest(writer: PortfolioWriter, requestId: string) {
  await writer.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`portfolio-request:${requestId}`}, 0))`);
}

/** The audit row of an already-processed request, if any (idempotent retries). */
export async function priorRequest(writer: PortfolioWriter, requestId: string) {
  const [row] = await writer.select().from(adminAuditLog).where(eq(adminAuditLog.requestId, requestId));
  return row ?? null;
}

import "server-only";
import { db } from "@/db";
import { auditEvents } from "@/db/schemas";
import { and, desc, eq, sql } from "drizzle-orm";
import { isChecklistSnapshot, type ChecklistSnapshot } from "@/lib/cleaner/checklist-snapshot";

type Reader = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Audited reissues layer over the immutable original acceptance record. */
export async function latestChecklistRevision(jobId: string, reader: Reader = db) {
  const [row] = await reader.select().from(auditEvents).where(and(
    eq(auditEvents.subjectId, jobId), eq(auditEvents.kind, "checklist_reissued"),
  )).orderBy(desc(sql`coalesce((${auditEvents.payload}->>'executionRevision')::bigint,0)`), desc(auditEvents.createdAt), desc(auditEvents.id)).limit(1);
  if (!row) return null;
  if (!isChecklistSnapshot(row.payload.next)) throw new Error("Recorded checklist revision requires review");
  const revision = Number(row.payload.executionRevision ?? 0);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid checklist revision");
  return { snapshot: row.payload.next, revision };
}
export async function effectiveChecklist(jobId: string, original: unknown, reader: Reader = db): Promise<ChecklistSnapshot | null> {
  return (await effectiveChecklistState(jobId, original, reader)).snapshot;
}
export async function effectiveChecklistState(jobId: string, original: unknown, reader: Reader = db) {
  const revised = await latestChecklistRevision(jobId, reader);
  if (revised) return revised;
  if (original == null) return { snapshot: null, revision: 0 };
  if (!isChecklistSnapshot(original)) throw new Error("Issued checklist requires review");
  return { snapshot: original, revision: 0 };
}

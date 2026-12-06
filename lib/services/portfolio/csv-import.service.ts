import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/db";
import { calendarFeeds, csvImportBatches, customers, properties, type CsvImportBatch } from "@/db/schemas";
import { and, desc, eq, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  addressKey, classifyRows, COMMIT_CHUNK_ROWS, CSV_COLUMNS, CSV_MAX_BYTES, FEED_CHECK_CHUNK, parseUnitCsv, planFingerprint,
  resultsCsv, summarize, type CsvRowValues, type ExistingUnit, type FeedOwner, type ParsedRow, type ResultRow, type RowPlan,
} from "@/lib/portfolio/csv-import";
import { detectFeedSource, normalizeCalendarUrl } from "@/lib/calendar/url";
import { fetchCalendarEvents } from "@/lib/services/iCal/fetch-calendar";
import { geocodeAddressResult } from "@/lib/services/google-maps/geocoding";
import { setMultiPlatformListing } from "@/lib/services/calendar/feeds.service";
import { PortfolioError, priorRequest } from "./audit";
import { createUnit, updateUnit, type UnitFacts, type UnitLabels } from "./units.service";

/**
 * Phase 3B M5 CSV unit import (PRD §8.3 FR-A3.2-A3.6; client D01.2b, N-A4). Admin-only.
 *
 * preview  → parse, validate, classify; store a `csv_import_batches` row (0083) with
 *            per-row outcomes and no credential columns. Nothing else is written.
 * feeds    → fetch each new calendar link through the shared checks (≤ 3 per request).
 * commit   → re-send the same file (SHA-256 must match); apply the next ≤ 25 rows,
 *            sequentially, through the M1 unit service. Each row has a request id derived
 *            from the batch and row, so a retried chunk never applies a row twice.
 *
 * The file is never stored. Units are created in setup (needs details / ready), never
 * active, so no job or charge can follow from an import (FR-A3.4, FR-A3.6).
 */
const FEED_CHECK_TIMEOUT_MS = 8_000;

type BatchResult = {
  version: 1;
  rows: ResultRow[];
  notInFile: { propertyId: string; label: string }[];
  /** addressKey → coordinates (null = could not be verified); geocoding runs once per address. */
  geocodes: Record<string, { latitude: number; longitude: number } | null>;
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function requestIdFor(batchId: string, row: number, what: string) {
  const h = createHash("sha256").update(`csv-import:${batchId}:${row}:${what}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const label = (p: { buildingLabel: string | null; unitLabel: string | null; address: string }) =>
  [p.buildingLabel, p.unitLabel].filter(Boolean).join(" ") ? `${[p.buildingLabel, p.unitLabel].filter(Boolean).join(" ")} (${p.address})` : p.address;

function readFile(csv: string) {
  if (Buffer.byteLength(csv, "utf8") > CSV_MAX_BYTES) throw new PortfolioError("The file is larger than 1 MB. Split it into smaller files.", 413);
  return { sha: sha256(csv), parsed: parseUnitCsv(csv) };
}

/** The customer's units (archived included: unit IDs stay unique) and every unit already using a calendar link. */
async function loadContext(customerId: string) {
  const [owner] = await db.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId));
  if (!owner) throw new PortfolioError("Customer not found.", 404);
  const units = await db.select().from(properties).where(eq(properties.customerId, customerId));
  const feeds = await db.select({ propertyId: calendarFeeds.propertyId, normalizedUrl: calendarFeeds.normalizedUrl })
    .from(calendarFeeds).where(eq(calendarFeeds.state, "active"));
  const feedOf = new Map(feeds.map((f) => [f.propertyId, f.normalizedUrl]));
  const existing: ExistingUnit[] = units.map((p) => ({
    id: p.id, externalUnitId: p.externalUnitId, buildingLabel: p.buildingLabel, unitLabel: p.unitLabel, address: p.address,
    setupStatus: p.setupStatus as ExistingUnit["setupStatus"],
    feedKey: feedOf.get(p.id) ?? (p.iCalUrl ? normalizeCalendarUrl(p.iCalUrl) : null),
    values: {
      externalUnitId: p.externalUnitId, buildingLabel: p.buildingLabel, unitLabel: p.unitLabel,
      bedCount: p.bedCount, bathCount: p.bathCount, sqFt: p.sqFt, laundryType: p.laundryType, laundryLoads: p.laundryLoads,
      petsAllowed: p.petsAllowed, hasHotTub: p.hasHotTub, hotTubServiceLevel: p.hotTubServiceLevel, hotTubDrain: p.hotTubDrain,
      hotTubDrainCadence: p.hotTubDrainCadence, defaultCheckInTime: p.defaultCheckInTime, defaultCheckOutTime: p.defaultCheckOutTime,
      iCalUrl: p.iCalUrl, multiPlatformListing: p.multiPlatformListing, entryMethod: p.entryMethod,
      entryInstructions: p.entryInstructions, parkingInstructions: p.parkingInstructions, specialInstructions: p.specialInstructions,
    },
  }));
  // Every live unit (any customer) that already uses a calendar link: its active feed, or before
  // activation its stored link (IC-15 duplicate rule, applied to imports as to manual attach).
  const linked = await db.select({ id: properties.id, customerId: properties.customerId, address: properties.address,
    buildingLabel: properties.buildingLabel, unitLabel: properties.unitLabel, iCalUrl: properties.iCalUrl })
    .from(properties).where(and(ne(properties.setupStatus, "archived"), or(isNotNull(properties.iCalUrl),
      sql`exists (select 1 from calendar_feeds f where f.property_id = properties.id and f.state = 'active')`)));
  const feedOwners: FeedOwner[] = [];
  for (const p of linked) {
    const keys = new Set([feedOf.get(p.id), p.iCalUrl ? normalizeCalendarUrl(p.iCalUrl) : undefined].filter(Boolean) as string[]);
    const who = p.customerId === customerId ? label(p) : `another customer's unit (${p.address})`;
    for (const feedKey of keys) feedOwners.push({ feedKey, propertyId: p.id, label: who });
  }
  return { existing, feedOwners };
}

function plan(parsed: ParsedRow[], ctx: Awaited<ReturnType<typeof loadContext>>) {
  return classifyRows(parsed, ctx.existing, ctx.feedOwners);
}

/** FR-A3.3: preview. Writes only the batch record; no unit, feed or job. */
export async function previewImport(input: { customerId: string; csv: string; actor: string }) {
  const { sha, parsed } = readFile(input.csv);
  if (parsed.fileErrors.length) return { batchId: null, fileErrors: parsed.fileErrors };
  const ctx = await loadContext(input.customerId);
  const rows = plan(parsed.rows, ctx);
  const matched = new Set(rows.map((r) => r.propertyId).filter(Boolean));
  const notInFile = ctx.existing.filter((u) => u.setupStatus !== "archived" && !matched.has(u.id))
    .map((u) => ({ propertyId: u.id, label: label(u) }));
  const summary = summarize(rows);
  const result: BatchResult = { version: 1, rows, notInFile, geocodes: {} };
  const [batch] = await db.insert(csvImportBatches).values({
    customerId: input.customerId, actor: input.actor, fileSha256: sha, rowCount: rows.length,
    created: summary.create, updated: summary.update, unchanged: summary.unchanged, errors: summary.error + summary.duplicate, result,
  }).returning({ id: csvImportBatches.id });
  return { batchId: batch.id, fileErrors: [], summary, rows, notInFile, feedChecks: rows.filter((r) => r.feedCheck).map((r) => r.row) };
}

async function loadBatch(batchId: string, sha: string) {
  const [batch] = await db.select().from(csvImportBatches).where(eq(csvImportBatches.id, batchId));
  if (!batch) throw new PortfolioError("Import not found. Preview the file again.", 404);
  if (batch.fileSha256 !== sha) throw new PortfolioError("This is not the file that was previewed. Preview it again.", 409);
  return batch as CsvImportBatch & { result: BatchResult };
}

/** AC-25 / FR-A3.6: check new calendar links with the same fetch and limits as feed attach. */
export async function checkImportFeeds(input: { batchId: string; csv: string; rows: number[] }) {
  const { sha, parsed } = readFile(input.csv);
  const batch = await loadBatch(input.batchId, sha);
  if (batch.state !== "previewed") throw new PortfolioError("This import is finished.", 409);
  const wanted = [...new Set(input.rows)].slice(0, FEED_CHECK_CHUNK);
  const targets = wanted.map((row) => ({ row, plan: batch.result.rows.find((r) => r.row === row && r.feedCheck), parsed: parsed.rows.find((r) => r.row === row) }))
    .filter((t) => t.plan && t.parsed?.values.iCalUrl);
  // Network only (no DB): the links are independent, so they are fetched together within one request's time budget.
  const checks = await Promise.all(targets.map(async (t) => {
    const url = t.parsed!.values.iCalUrl!;
    const fetched = await fetchCalendarEvents(url, { timeoutMs: FEED_CHECK_TIMEOUT_MS });
    if (!fetched.ok) return { row: t.row, ok: false, message: `Calendar link failed: ${fetched.error}.` };
    const source = detectFeedSource(url, fetched.events.map((e) => String(e.uid ?? "")));
    return { row: t.row, ok: true, message: `Calendar link read: ${fetched.events.length} event${fetched.events.length === 1 ? "" : "s"} (${source}).` };
  }));
  await db.transaction(async (tx) => {
    const [locked] = await tx.select({ result: csvImportBatches.result, state: csvImportBatches.state }).from(csvImportBatches)
      .where(eq(csvImportBatches.id, batch.id)).for("update");
    if (locked.state !== "previewed") throw new PortfolioError("This import is finished.", 409);
    const result = locked.result as BatchResult;
    for (const c of checks) {
      const row = result.rows.find((r) => r.row === c.row);
      if (row) row.feed = { ok: c.ok, message: c.message };
    }
    await tx.update(csvImportBatches).set({ result }).where(eq(csvImportBatches.id, batch.id));
  });
  return { checks };
}

function fieldOf(column: string) { return CSV_COLUMNS.find((c) => c.column === column)!.field; }

/** The values for this row's write: create = every given column; update = changed columns only. */
function writeValues(values: Partial<CsvRowValues>, changes: string[]) {
  const out: Record<string, unknown> = {};
  for (const column of changes) {
    const field = fieldOf(column);
    if (field === "multiPlatformListing" || field === "address") continue;
    out[field] = values[field as keyof CsvRowValues];
  }
  return out as UnitFacts & UnitLabels;
}

async function coordinatesFor(address: string, cache: BatchResult["geocodes"]) {
  const key = addressKey(address);
  if (!(key in cache)) {
    const geocode = await geocodeAddressResult(address);
    cache[key] = geocode.status === "ok" ? { latitude: geocode.coordinates.latitude, longitude: geocode.coordinates.longitude } : null;
  }
  return cache[key];
}

/** FR-A3.4: apply the next ≤ 25 rows. Call again until `done`. */
export async function commitImportChunk(input: { batchId: string; csv: string; actor: string }) {
  const { sha, parsed } = readFile(input.csv);
  const batch = await loadBatch(input.batchId, sha);
  if (batch.state === "committed") return { done: true, processed: batch.processedRows, rowCount: batch.rowCount, rows: [] as ResultRow[] };
  if (batch.state !== "previewed") throw new PortfolioError("This import stopped. Preview the file again.", 409);
  const result = batch.result;
  const unchecked = result.rows.filter((r) => r.feedCheck && !r.feed);
  if (unchecked.length) throw new PortfolioError(`Check the calendar links first (rows ${unchecked.map((r) => r.row).join(", ")}).`, 409);

  const start = batch.processedRows;
  const chunk = result.rows.slice(start, start + COMMIT_CHUNK_ROWS);
  const ctx = await loadContext(batch.customerId);
  const current = new Map(plan(parsed.rows, ctx).map((p) => [p.row, p]));
  const done: ResultRow[] = [];
  for (const stored of chunk) {
    done.push(await applyRow({ batch, stored, current: current.get(stored.row), parsed: parsed.rows.find((r) => r.row === stored.row), actor: input.actor, geocodes: result.geocodes }));
  }

  const rows = result.rows.map((r) => done.find((d) => d.row === r.row) ?? r);
  const processed = start + chunk.length;
  const finished = processed >= batch.rowCount;
  const count = (applied: ResultRow["applied"]) => rows.filter((r) => r.applied === applied).length;
  const pending = rows.slice(processed);
  const [saved] = await db.update(csvImportBatches).set({
    processedRows: processed, result: { ...result, rows },
    // During commit the counts become what happened (pending rows still count as previewed).
    created: count("created") + pending.filter((r) => r.outcome === "create").length,
    updated: count("updated") + pending.filter((r) => r.outcome === "update").length,
    unchanged: count("unchanged") + pending.filter((r) => r.outcome === "unchanged").length,
    errors: count("skipped") + count("failed") + pending.filter((r) => r.outcome === "error" || r.outcome === "duplicate").length,
    ...(finished ? { state: "committed" as const, committedAt: new Date() } : {}),
  }).where(and(eq(csvImportBatches.id, batch.id), eq(csvImportBatches.processedRows, start), eq(csvImportBatches.state, "previewed")))
    .returning({ id: csvImportBatches.id });
  // Another request saved this step first. Rows are idempotent, so nothing was applied twice.
  if (!saved) throw new PortfolioError("Another import step finished at the same time. Continue to resume.", 409);
  return { done: finished, processed, rowCount: batch.rowCount, rows: done };
}

async function applyRow(input: {
  batch: CsvImportBatch; stored: ResultRow; current: RowPlan | undefined; parsed: ParsedRow | undefined; actor: string; geocodes: BatchResult["geocodes"];
}): Promise<ResultRow> {
  const { batch, stored, current, parsed } = input;
  if (stored.outcome === "error" || stored.outcome === "duplicate") return { ...stored, applied: "skipped" };
  if (stored.outcome === "unchanged") return { ...stored, applied: "unchanged" };
  if (stored.feedCheck && !stored.feed?.ok) return { ...stored, applied: "skipped", messages: [...stored.messages, "Not imported: fix the calendar link and import again."] };
  const requestId = requestIdFor(batch.id, stored.row, stored.outcome);
  const reason = `CSV import ${batch.id}, row ${stored.row}`;
  try {
    const prior = await priorRequest(db, requestId);
    if (prior) return { ...stored, propertyId: prior.entityId, applied: stored.outcome === "create" ? "created" : "updated", setupStatus: await statusOf(prior.entityId) };
    if (!current || !parsed || planFingerprint(current) !== planFingerprint(stored))
      return { ...stored, applied: "skipped", messages: [...stored.messages, `Changed since the preview (now: ${current?.outcome ?? "missing"}). Preview the file again.`] };
    const values = parsed.values;
    if (stored.outcome === "create") {
      const address = values.address!;
      const coordinates = await coordinatesFor(address, input.geocodes);
      const created = await createUnit(batch.customerId, { ...writeValues(values, stored.changes), address }, input.actor, requestId,
        { coordinates, reason, ...(values.multiPlatformListing !== undefined ? { multiPlatformListing: values.multiPlatformListing } : {}) });
      return { ...stored, propertyId: created!.propertyId, applied: "created", setupStatus: await statusOf(created!.propertyId) };
    }
    const propertyId = stored.propertyId!;
    const patch = writeValues(values, stored.changes);
    if (Object.keys(patch).length) await updateUnit(propertyId, patch, input.actor, requestId, { reason });
    if (stored.changes.includes("multi_platform_listing"))
      await setMultiPlatformListing(propertyId, !!values.multiPlatformListing, input.actor, reason, requestIdFor(batch.id, stored.row, "multi_platform_listing"));
    return { ...stored, applied: "updated", setupStatus: await statusOf(propertyId) };
  } catch (error) {
    if (error instanceof PortfolioError) return { ...stored, applied: "failed", messages: [...stored.messages, error.message] };
    console.error("[csv-import] row failed", { batchId: batch.id, row: stored.row, error: error instanceof Error ? error.message : String(error) });
    return { ...stored, applied: "failed", messages: [...stored.messages, "Could not save this row. Import the file again to retry it."] };
  }
}

async function statusOf(propertyId: string) {
  const [p] = await db.select({ setupStatus: properties.setupStatus }).from(properties).where(eq(properties.id, propertyId));
  return p?.setupStatus ?? null;
}

/** FR-A3.5: results file (no credential columns, formula-safe cells). */
export async function importResultsCsv(batchId: string) {
  const [batch] = await db.select().from(csvImportBatches).where(eq(csvImportBatches.id, batchId));
  if (!batch) throw new PortfolioError("Import not found.", 404);
  const result = batch.result as BatchResult;
  return { csv: resultsCsv(result.rows, result.notInFile), customerId: batch.customerId, createdAt: batch.createdAt };
}

export async function recentImports(customerId: string) {
  return db.select({ id: csvImportBatches.id, state: csvImportBatches.state, rowCount: csvImportBatches.rowCount, processedRows: csvImportBatches.processedRows,
    created: csvImportBatches.created, updated: csvImportBatches.updated, unchanged: csvImportBatches.unchanged, errors: csvImportBatches.errors,
    createdAt: csvImportBatches.createdAt, committedAt: csvImportBatches.committedAt })
    .from(csvImportBatches).where(eq(csvImportBatches.customerId, customerId)).orderBy(desc(csvImportBatches.createdAt)).limit(10);
}

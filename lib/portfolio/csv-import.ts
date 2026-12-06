import Papa from "papaparse";
import { z } from "zod";
import { unitFactsSchema, unitLabelsSchema } from "@/lib/services/portfolio/schemas";
import { normalizeCalendarUrl, publicCalendarUrl } from "@/lib/calendar/url";

/**
 * Phase 3B M5 CSV unit import, pure part (PRD §8.3 FR-A3.1-A3.5; client D01.2b, N-A4).
 * Parses and validates a unit file, then classifies each row against the customer's
 * existing units as create / update / unchanged / error / duplicate. No DB, no network:
 * the server service supplies the existing units and runs the calendar-link checks.
 *
 * Rules (M5 defaults, plans/phase3b-m5-traceability.md):
 * - Every row needs `external_unit_id` or `unit_label`, so a re-import finds the unit again.
 * - A blank cell means "not given": a new unit leaves it missing (needs details); an
 *   existing unit keeps its value. Import never clears a value.
 * - Matching: unit ID, then building + unit number, then calendar link. Keys that point
 *   at different units are an error; nothing is guessed.
 * - A live unit's facts and address are never changed here (its page propagates changes
 *   to scheduled cleans); labels, a first unit ID and the multi-platform flag may be.
 * - Import never activates, never charges and never deletes; units missing from the
 *   file are only reported (FR-A3.5).
 */

export const CSV_MAX_BYTES = 1_000_000;
export const CSV_MAX_ROWS = 500;
export const COMMIT_CHUNK_ROWS = 25;
export const FEED_CHECK_CHUNK = 3;

type Kind = "label" | "address" | "int" | "number" | "bool" | "enum" | "time" | "url" | "text";
/** Column → request field. The template, the parser and the validator all read this list (AC-21). */
export const CSV_COLUMNS = [
  { column: "external_unit_id", field: "externalUnitId", kind: "label" },
  { column: "building_label", field: "buildingLabel", kind: "label" },
  { column: "unit_label", field: "unitLabel", kind: "label" },
  { column: "address", field: "address", kind: "address" },
  { column: "bedrooms", field: "bedCount", kind: "int" },
  { column: "bathrooms", field: "bathCount", kind: "number" },
  { column: "sq_ft", field: "sqFt", kind: "int" },
  { column: "laundry_type", field: "laundryType", kind: "enum" },
  { column: "laundry_loads", field: "laundryLoads", kind: "int" },
  { column: "pets_allowed", field: "petsAllowed", kind: "bool" },
  { column: "hot_tub", field: "hasHotTub", kind: "bool" },
  { column: "hot_tub_service", field: "hotTubServiceLevel", kind: "bool" },
  { column: "hot_tub_drain", field: "hotTubDrain", kind: "bool" },
  { column: "drain_cadence", field: "hotTubDrainCadence", kind: "enum" },
  { column: "checkout_time", field: "defaultCheckOutTime", kind: "time" },
  { column: "checkin_time", field: "defaultCheckInTime", kind: "time" },
  { column: "ical_url", field: "iCalUrl", kind: "url" },
  { column: "multi_platform_listing", field: "multiPlatformListing", kind: "bool" },
  { column: "entry_method", field: "entryMethod", kind: "enum" },
  { column: "entry_instructions", field: "entryInstructions", kind: "text" },
  { column: "parking_instructions", field: "parkingInstructions", kind: "text" },
  { column: "special_instructions", field: "specialInstructions", kind: "text" },
] as const satisfies readonly { column: string; field: string; kind: Kind }[];

export type CsvColumn = (typeof CSV_COLUMNS)[number]["column"];
export type CsvField = (typeof CSV_COLUMNS)[number]["field"];
const byField = new Map<string, CsvColumn>(CSV_COLUMNS.map((c) => [c.field, c.column]));
const LABEL_FIELDS = new Set<CsvField>(["externalUnitId", "buildingLabel", "unitLabel"]);
/** Never written to results, audit or logs (credentials, customer notes, the feed's secret token). */
export const PRIVATE_COLUMNS: readonly CsvColumn[] = ["ical_url", "entry_instructions", "parking_instructions", "special_instructions"];

/** The row schema is the admin unit-create schema (FR-A3.2) plus the import-only columns. */
export const csvRowSchema = unitFactsSchema.merge(unitLabelsSchema).extend({
  address: z.string().trim().min(5).max(300).optional(),
  multiPlatformListing: z.boolean().optional(),
  specialInstructions: z.string().trim().max(2000).nullable().optional(),
}).omit({ locationGroupId: true }).strict();
export type CsvRowValues = z.infer<typeof csvRowSchema>;

export function csvTemplate(): string {
  return `${CSV_COLUMNS.map((c) => c.column).join(",")}\r\n`;
}

const ENUMS: Record<string, readonly string[]> = {
  laundryType: ["in_unit", "off_site", "none"],
  hotTubDrainCadence: ["4_weeks", "6_weeks", "2_months", "3_months", "4_months"],
  entryMethod: ["smart_lock", "lockbox", "hidden_key", "customer_present", "front_desk", "garage_code", "gate_code", "other"],
};
const ENUM_ALIASES: Record<string, string> = { offsite: "off_site", inunit: "in_unit", in_suite: "in_unit", no: "none" };
const TRUE = new Set(["yes", "y", "true", "1"]), FALSE = new Set(["no", "n", "false", "0"]);

/** "16:00", "4:00 PM", "4pm" → "16:00". Null when not a time. */
export function parseTime(raw: string): string | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?$/i.exec(raw) ?? null;
  if (m) {
    let h = Number(m[1]); const min = Number(m[2] ?? "0");
    if (h < 1 || h > 12 || min > 59) return null;
    if (m[3].toLowerCase() === "p" && h !== 12) h += 12;
    if (m[3].toLowerCase() === "a" && h === 12) h = 0;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }
  const t = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(raw);
  return t ? `${t[1].padStart(2, "0")}:${t[2]}` : null;
}

type CellResult = { ok: true; value: unknown } | { ok: false; message: string };
function convertCell(kind: Kind, field: string, raw: string): CellResult {
  switch (kind) {
    case "label": case "address": case "text": return { ok: true, value: raw };
    case "int": {
      const n = Number(raw.replace(/,/g, ""));
      return Number.isInteger(n) ? { ok: true, value: n } : { ok: false, message: "must be a whole number" };
    }
    case "number": {
      const n = Number(raw);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, message: "must be a number" };
    }
    case "bool": {
      const v = raw.toLowerCase();
      return TRUE.has(v) ? { ok: true, value: true } : FALSE.has(v) ? { ok: true, value: false } : { ok: false, message: "must be yes or no" };
    }
    case "enum": {
      const v = raw.toLowerCase().replace(/[\s-]+/g, "_");
      const value = ENUM_ALIASES[v] ?? v;
      return ENUMS[field].includes(value) ? { ok: true, value } : { ok: false, message: `must be one of ${ENUMS[field].join(", ")}` };
    }
    case "time": {
      const value = parseTime(raw);
      return value ? { ok: true, value } : { ok: false, message: "must be a time like 16:00 or 4:00 PM" };
    }
    case "url": {
      const value = publicCalendarUrl(raw);
      return value ? { ok: true, value } : { ok: false, message: "must be the calendar's public https:// (or webcal://) link" };
    }
  }
}

export type ParsedRow = {
  /** Spreadsheet row number: the header is row 1, the first unit row 2. */
  row: number;
  values: Partial<CsvRowValues>;
  /** Columns that had a value in this row. */
  given: CsvColumn[];
  errors: string[];
};
export type ParsedFile = { fileErrors: string[]; columns: CsvColumn[]; rows: ParsedRow[] };

export function parseUnitCsv(text: string): ParsedFile {
  const fileErrors: string[] = [];
  const parsed = Papa.parse<string[]>(text.replace(/^﻿/, ""), { header: false, skipEmptyLines: false, delimiter: "," });
  const lines = parsed.data;
  const header = (lines[0] ?? []).map((h) => String(h).trim().toLowerCase());
  const known = new Map(CSV_COLUMNS.map((c) => [c.column as string, c]));
  const unknown = header.filter((h) => h && !known.has(h));
  const repeated = header.filter((h, i) => h && header.indexOf(h) !== i);
  if (!header.some(Boolean)) fileErrors.push("The file is empty. Start from the template.");
  if (unknown.length) fileErrors.push(`Unknown column${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Use the template's column names.`);
  if (repeated.length) fileErrors.push(`Repeated column${repeated.length > 1 ? "s" : ""}: ${[...new Set(repeated)].join(", ")}.`);
  if (header.length && !header.includes("external_unit_id") && !header.includes("unit_label")) fileErrors.push("Include external_unit_id or unit_label so each unit can be found again on re-import.");
  const rowErrors = new Map<number, string[]>();
  for (const e of parsed.errors) if (typeof e.row === "number" && e.row > 0)
    rowErrors.set(e.row, [...(rowErrors.get(e.row) ?? []), e.code === "MissingQuotes" || e.code === "InvalidQuotes" ? "has an unmatched quote" : e.message]);
  if (fileErrors.length) return { fileErrors, columns: [], rows: [] };

  const columns = header as CsvColumn[];
  const rows: ParsedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].map((c) => String(c ?? "").trim());
    if (cells.every((c) => !c)) continue;
    const errors = [...(rowErrors.get(i) ?? [])];
    if (cells.length > columns.length && cells.slice(columns.length).some(Boolean)) errors.push(`has ${cells.length} cells but the header has ${columns.length}`);
    const input: Record<string, unknown> = {};
    const given: CsvColumn[] = [];
    columns.forEach((column, index) => {
      const raw = cells[index] ?? "";
      if (!raw) return;
      const spec = known.get(column)!;
      given.push(column);
      const cell = convertCell(spec.kind, spec.field, raw);
      if (cell.ok) input[spec.field] = cell.value; else errors.push(`${column} ${cell.message}`);
    });
    const checked = csvRowSchema.partial().safeParse(input);
    if (!checked.success) for (const issue of checked.error.issues) {
      const column = byField.get(String(issue.path[0])) ?? String(issue.path[0]);
      errors.push(`${column}: ${issue.message}`);
    }
    const values = checked.success ? checked.data : (input as Partial<CsvRowValues>);
    if (!values.externalUnitId && !values.unitLabel) errors.push("needs external_unit_id or unit_label so a re-import finds this unit again");
    if ((values.hotTubServiceLevel || values.hotTubDrain || values.hotTubDrainCadence) && values.hasHotTub === false) errors.push("hot tub service, drain or cadence needs hot_tub = yes");
    rows.push({ row: i + 1, values, given, errors: [...new Set(errors)] });
  }
  if (rows.length === 0) fileErrors.push("The file has no unit rows.");
  if (rows.length > CSV_MAX_ROWS) fileErrors.push(`The file has ${rows.length} unit rows; the limit is ${CSV_MAX_ROWS}. Split it into smaller files.`);
  return fileErrors.length ? { fileErrors, columns, rows: [] } : { fileErrors, columns, rows };
}

/** One of the customer's units, in the import's own value shapes (server loads it). */
export type ExistingUnit = {
  id: string;
  externalUnitId: string | null; buildingLabel: string | null; unitLabel: string | null; address: string;
  setupStatus: "draft" | "needs_details" | "ready" | "active" | "archived";
  values: Partial<Record<CsvField, unknown>>;
  /** normalizeCalendarUrl of the active feed or, before activation, of properties.ical_url. */
  feedKey: string | null;
};
/** Any non-archived unit (any customer) already using a calendar link. */
export type FeedOwner = { feedKey: string; propertyId: string; label: string };

export type RowOutcome = "create" | "update" | "unchanged" | "error" | "duplicate";
export type RowPlan = {
  row: number; outcome: RowOutcome; propertyId: string | null;
  externalUnitId: string | null; buildingLabel: string | null; unitLabel: string | null; address: string | null;
  /** Columns that will be written (create: every given column; update: changed ones). */
  changes: CsvColumn[];
  messages: string[];
  /** A new calendar link: fetched and checked before commit (FR-A3.6, AC-25). */
  feedCheck: boolean;
};

const lower = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
const labelKey = (building: string | null | undefined, unit: string | null | undefined) => (unit ? `${lower(building)}\u0000${lower(unit)}` : null);
export const addressKey = (a: string) => a.toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();

/** Compare an import value with the stored one in the same shape. */
function same(field: CsvField, next: unknown, current: unknown): boolean {
  if (next === undefined) return true;
  if (current === undefined || current === null || current === "") return next === null || next === "";
  switch (field) {
    case "bathCount": case "bedCount": case "sqFt": case "laundryLoads": return Number(next) === Number(current);
    case "defaultCheckInTime": case "defaultCheckOutTime": return String(next).slice(0, 5) === String(current).slice(0, 5);
    case "iCalUrl": return normalizeCalendarUrl(String(next)) === normalizeCalendarUrl(String(current));
    case "externalUnitId": return String(next).trim() === String(current).trim();
    case "address": return addressKey(String(next)) === addressKey(String(current));
    case "buildingLabel": case "unitLabel": return lower(String(next)) === lower(String(current)) && String(next).trim() === String(current).trim();
    default: return typeof next === "string" ? next.trim() === String(current).trim() : next === current;
  }
}

function describe(u: ExistingUnit) {
  return [u.buildingLabel, u.unitLabel].filter(Boolean).join(" ") || u.externalUnitId || u.address;
}

/**
 * FR-A3.3: classify every row. Pure; `existing` is this customer's units including
 * archived ones (unit IDs stay unique across archive), `feedOwners` every live unit
 * of any customer that already has a calendar link.
 */
export function classifyRows(rows: ParsedRow[], existing: ExistingUnit[], feedOwners: FeedOwner[]): RowPlan[] {
  const counts = { ext: new Map<string, number[]>(), label: new Map<string, number[]>(), feed: new Map<string, number[]>() };
  const add = (m: Map<string, number[]>, k: string | null, row: number) => { if (k) m.set(k, [...(m.get(k) ?? []), row]); };
  for (const r of rows) {
    add(counts.ext, r.values.externalUnitId?.trim() || null, r.row);
    add(counts.label, labelKey(r.values.buildingLabel, r.values.unitLabel), r.row);
    add(counts.feed, r.values.iCalUrl ? normalizeCalendarUrl(r.values.iCalUrl) : null, r.row);
  }
  const live = existing.filter((u) => u.setupStatus !== "archived");

  return rows.map((r): RowPlan => {
    const v = r.values;
    const base = {
      row: r.row, propertyId: null as string | null, externalUnitId: v.externalUnitId?.trim() || null,
      buildingLabel: v.buildingLabel?.trim() || null, unitLabel: v.unitLabel?.trim() || null, address: v.address?.trim() || null,
      changes: [] as CsvColumn[], messages: [] as string[], feedCheck: false,
    };
    const ext = base.externalUnitId, lkey = labelKey(v.buildingLabel, v.unitLabel), feed = v.iCalUrl ? normalizeCalendarUrl(v.iCalUrl) : null;
    const twins = [
      ...(ext && counts.ext.get(ext)!.length > 1 ? [`the same unit ID as row ${counts.ext.get(ext)!.filter((n) => n !== r.row).join(", ")}`] : []),
      ...(lkey && counts.label.get(lkey)!.length > 1 ? [`the same building and unit number as row ${counts.label.get(lkey)!.filter((n) => n !== r.row).join(", ")}`] : []),
      ...(feed && counts.feed.get(feed)!.length > 1 ? [`the same calendar link as row ${counts.feed.get(feed)!.filter((n) => n !== r.row).join(", ")}`] : []),
    ];
    if (twins.length) return { ...base, outcome: "duplicate", messages: [`Has ${twins.join("; ")}. Neither row is imported until the file has one row per unit.`] };
    if (r.errors.length) return { ...base, outcome: "error", messages: r.errors };

    const byExt = ext ? existing.find((u) => u.externalUnitId?.trim() === ext) : undefined;
    const byLabel = lkey ? live.find((u) => labelKey(u.buildingLabel, u.unitLabel) === lkey) : undefined;
    const byFeed = feed ? live.find((u) => u.feedKey === feed) : undefined;
    if (byExt?.setupStatus === "archived") return { ...base, outcome: "error", messages: [`Unit ID ${ext} belongs to an archived unit. Use a new unit ID.`] };
    const matched = [byExt && ["unit ID", byExt], byLabel && ["building and unit number", byLabel], byFeed && ["calendar link", byFeed]]
      .filter(Boolean) as [string, ExistingUnit][];
    const target = matched[0]?.[1];
    if (matched.some(([, u]) => u.id !== target?.id))
      return { ...base, outcome: "error", messages: [`Matches different units: ${matched.map(([how, u]) => `by ${how} → ${describe(u)}`).join("; ")}. Fix the row so it names one unit.`] };
    const foreignFeed = feed ? feedOwners.find((o) => o.feedKey === feed && o.propertyId !== target?.id) : undefined;
    if (foreignFeed) return { ...base, outcome: "error", messages: [`This calendar link is already used by ${foreignFeed.label}. Each unit needs its own calendar.`] };

    if (!target) {
      const messages: string[] = [];
      if (!base.address) messages.push("address is required for a new unit");
      const laundry = v.laundryType;
      if ((laundry === "in_unit" || laundry === "off_site") && !v.laundryLoads) messages.push("laundry_loads is required when laundry_type is in_unit or off_site");
      if ((v.hotTubServiceLevel || v.hotTubDrain || v.hotTubDrainCadence) && !v.hasHotTub) messages.push("hot tub service, drain or cadence needs hot_tub = yes");
      if (messages.length) return { ...base, outcome: "error", messages };
      return { ...base, outcome: "create", changes: [...r.given], feedCheck: !!v.iCalUrl,
        messages: ["New unit; it stays in setup until the customer activates it. Import never activates or charges."] };
    }

    const changes = r.given.filter((column) => {
      const field = CSV_COLUMNS.find((c) => c.column === column)!.field;
      return !same(field, v[field as keyof CsvRowValues], field === "address" ? target.address : target.values[field]);
    });
    const withTarget = { ...base, propertyId: target.id };
    if (!changes.length) return { ...withTarget, outcome: "unchanged", messages: [`Matches ${describe(target)}; nothing to change.`] };
    const problems: string[] = [];
    if (changes.includes("address")) problems.push("the address differs from the unit's; change an address on the unit's page");
    if (changes.includes("external_unit_id") && target.externalUnitId) problems.push(`the unit already has unit ID ${target.externalUnitId}`);
    const facts = changes.filter((c) => !LABEL_FIELDS.has(CSV_COLUMNS.find((x) => x.column === c)!.field) && c !== "multi_platform_listing" && c !== "address");
    if (target.setupStatus === "active" && facts.length)
      problems.push(`${describe(target)} is live: change ${facts.join(", ")} on its page so scheduled cleans update correctly`);
    const merged = { ...target.values, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) } as Record<string, unknown>;
    if ((merged.laundryType === "in_unit" || merged.laundryType === "off_site") && !merged.laundryLoads)
      problems.push("laundry_loads is required when laundry_type is in_unit or off_site");
    if ((merged.hotTubServiceLevel || merged.hotTubDrain) && !merged.hasHotTub) problems.push("hot tub service or drain needs hot_tub = yes");
    if (problems.length) return { ...withTarget, outcome: "error", messages: [...problems.map((p) => p[0].toUpperCase() + p.slice(1) + "."), "Nothing in this row is applied."] };
    return { ...withTarget, outcome: "update", changes, feedCheck: changes.includes("ical_url"),
      messages: [`Updates ${describe(target)}: ${changes.join(", ")}.`] };
  });
}

export function summarize(plans: RowPlan[]) {
  const s = { create: 0, update: 0, unchanged: 0, error: 0, duplicate: 0 };
  for (const p of plans) s[p.outcome]++;
  return s;
}

/** What the commit must find again for a row to be applied (no values, so no credentials). */
export const planFingerprint = (p: Pick<RowPlan, "outcome" | "propertyId" | "changes">) =>
  `${p.outcome}|${p.propertyId ?? ""}|${[...p.changes].sort().join(",")}`;

/** Spreadsheet formula injection guard for cells we write back out. */
export function safeCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export type ResultRow = RowPlan & { applied?: "created" | "updated" | "unchanged" | "skipped" | "failed"; setupStatus?: string | null;
  feed?: { ok: boolean; message: string } | null };

/** FR-A3.5: downloadable results. Never includes PRIVATE_COLUMNS. */
export function resultsCsv(rows: ResultRow[], notInFile: { propertyId: string; label: string }[]): string {
  const data = rows.map((r) => [r.row, r.outcome, r.applied ?? "", r.externalUnitId, r.buildingLabel, r.unitLabel, r.address,
    r.setupStatus ?? "", r.propertyId ?? "", r.changes.join(" "), [...r.messages, ...(r.feed && !r.feed.ok ? [r.feed.message] : [])].join(" ")].map(safeCell));
  for (const u of notInFile) data.push(["", "not_in_file", "kept", "", "", "", safeCell(u.label), "", u.propertyId, "", "Not in this file; units are never deleted by import."]);
  return Papa.unparse({ fields: ["row", "outcome", "result", "external_unit_id", "building_label", "unit_label", "address", "setup_status", "property_id", "changes", "messages"], data }, { quotes: true }) + "\r\n";
}

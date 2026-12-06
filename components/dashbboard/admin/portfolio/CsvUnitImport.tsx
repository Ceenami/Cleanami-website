"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

/**
 * Phase 3B M5 CSV unit import (PRD §8.3; client D01.2b, N-A4). Admin-only, client-only:
 * calls admin-guarded APIs and adds nothing to the shared [slug] SSR payload.
 * Flow: template → choose file → preview (nothing saved) → calendar links checked →
 * import in steps of 25 rows → results file. The file stays in this browser tab; the
 * server keeps only per-row outcomes.
 */
type Outcome = "create" | "update" | "unchanged" | "error" | "duplicate";
type Row = {
  row: number; outcome: Outcome; propertyId: string | null; externalUnitId: string | null; buildingLabel: string | null;
  unitLabel: string | null; address: string | null; changes: string[]; messages: string[]; feedCheck: boolean;
  feed?: { ok: boolean; message: string } | null; applied?: "created" | "updated" | "unchanged" | "skipped" | "failed"; setupStatus?: string | null;
};
type Preview = { batchId: string | null; fileErrors: string[]; summary?: Record<Outcome, number>; rows?: Row[];
  notInFile?: { propertyId: string; label: string }[]; feedChecks?: number[] };
type Recent = { id: string; state: string; rowCount: number; created: number; updated: number; unchanged: number; errors: number; createdAt: string };

const MAX_BYTES = 1_000_000;
const FEED_CHUNK = 3;
const OUTCOME: Record<Outcome, { label: string; style: string }> = {
  create: { label: "New unit", style: "bg-teal-100 text-teal-900" },
  update: { label: "Update", style: "bg-blue-100 text-blue-900" },
  unchanged: { label: "Unchanged", style: "bg-gray-100 text-gray-800" },
  error: { label: "Error", style: "bg-red-100 text-red-900" },
  duplicate: { label: "Duplicate", style: "bg-amber-100 text-amber-900" },
};
const SETUP: Record<string, string> = { draft: "Draft", needs_details: "Needs details", ready: "Ready", active: "Active", archived: "Archived" };

async function post<T>(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

export function CsvUnitImport({ customerId, onImported }: { customerId: string; onImported: () => void }) {
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const recent = useQuery<{ imports: Recent[] }>({
    queryKey: ["admin-unit-imports", customerId],
    queryFn: async () => { const r = await fetch(`/api/admin/portfolio/units/import?customerId=${customerId}`, { cache: "no-store" }); if (!r.ok) throw new Error("load"); return r.json(); },
  });

  function reset() { setPreview(null); setRows([]); setDone(false); setError(null); }

  async function choose(file: File | undefined) {
    reset(); setCsv(null); setFileName(file?.name ?? "");
    if (!file) return;
    if (file.size > MAX_BYTES) { setError("The file is larger than 1 MB. Split it into smaller files."); return; }
    setCsv(await file.text());
  }

  async function runPreview() {
    if (!csv) return;
    reset(); setBusy("Checking the file…");
    try {
      const r = await post<Preview>("/api/admin/portfolio/units/import/preview", { customerId, csv });
      if (!r.ok && r.status !== 422) throw new Error(r.data.error ?? "Could not read the file.");
      setPreview(r.data); setRows(r.data.rows ?? []);
      const checks = r.data.feedChecks ?? [];
      if (r.data.batchId && checks.length) await runFeedChecks(r.data.batchId, checks);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not read the file."); }
    finally { setBusy(null); }
  }

  // AC-25: each new calendar link is fetched by the server, three per request.
  async function runFeedChecks(batchId: string, checks: number[]) {
    for (let i = 0; i < checks.length; i += FEED_CHUNK) {
      setBusy(`Checking calendar links ${Math.min(i + FEED_CHUNK, checks.length)} of ${checks.length}…`);
      const r = await post<{ checks: { row: number; ok: boolean; message: string }[] }>(`/api/admin/portfolio/units/import/${batchId}/feeds`,
        { csv, rows: checks.slice(i, i + FEED_CHUNK) });
      if (!r.ok) throw new Error(r.data.error ?? "Could not check the calendar links.");
      setRows((prev) => prev.map((row) => { const c = r.data.checks.find((x) => x.row === row.row); return c ? { ...row, feed: { ok: c.ok, message: c.message } } : row; }));
    }
  }

  async function runImport() {
    if (!csv || !preview?.batchId) return;
    setError(null);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const r = await post<{ done: boolean; processed: number; rowCount: number; rows: Row[] }>(`/api/admin/portfolio/units/import/${preview.batchId}/commit`, { csv });
        // 409 "another step finished at the same time": rows are idempotent, so just continue.
        if (!r.ok && !(r.status === 409 && /same time/.test(r.data.error ?? ""))) throw new Error(r.data.error ?? "The import stopped.");
        if (r.ok) {
          setRows((prev) => prev.map((row) => r.data.rows.find((x) => x.row === row.row) ?? row));
          setBusy(`Importing… ${r.data.processed} of ${r.data.rowCount} rows`);
          if (r.data.done) { setDone(true); break; }
        }
      }
      onImported(); void recent.refetch();
    } catch (e) { setError(`${e instanceof Error ? e.message : "The import stopped."} Rows already imported are kept; Import again continues safely.`); }
    finally { setBusy(null); }
  }

  const summary = preview?.summary;
  const pendingChecks = rows.some((r) => r.feedCheck && !r.feed);
  const failedLinks = rows.filter((r) => r.feedCheck && r.feed && !r.feed.ok).length;
  const toWrite = rows.filter((r) => (r.outcome === "create" || r.outcome === "update") && !(r.feedCheck && r.feed && !r.feed.ok)).length;

  return (
    <section className="border-t pt-4 space-y-3" aria-labelledby="csv-import-heading">
      <h3 id="csv-import-heading" className="font-medium">Import units from a CSV file</h3>
      <p className="text-sm text-gray-600">
        Up to 500 units, 1 MB. Every row needs a unit ID or unit number so a later re-import finds it again. Blank cells leave a unit&apos;s
        value as it is. New units stay in setup until the customer activates them: the import never activates, charges or deletes a unit.{" "}
        <a className="text-teal-700 underline" href="/api/admin/portfolio/units/import/template" download>Download the template</a>
      </p>
      <details className="text-sm text-gray-600">
        <summary className="cursor-pointer text-teal-700">Allowed values</summary>
        <ul className="list-disc pl-5 mt-1 space-y-0.5">
          <li>laundry_type: in_unit, off_site or none (laundry_loads is required for in_unit and off_site)</li>
          <li>yes/no columns: pets_allowed, hot_tub, hot_tub_service, hot_tub_drain, multi_platform_listing</li>
          <li>drain_cadence: 4_weeks, 6_weeks, 2_months, 3_months or 4_months</li>
          <li>checkout_time, checkin_time: 10:00 or 10:00 AM (Eastern)</li>
          <li>entry_method: smart_lock, lockbox, hidden_key, customer_present, front_desk, garage_code, gate_code or other</li>
          <li>ical_url: the listing&apos;s public https:// or webcal:// calendar link; each link is checked before import</li>
          <li>A live unit&apos;s facts, address and calendar are changed on its own page, not by import.</li>
        </ul>
      </details>

      <div className="flex flex-wrap items-end gap-2 text-sm">
        <label className="flex flex-col">CSV file
          <input type="file" accept=".csv,text/csv" onChange={(e) => void choose(e.target.files?.[0])} className="border rounded px-2 py-1" />
        </label>
        <button type="button" disabled={!csv || !!busy} onClick={() => void runPreview()} className="px-3 py-2 bg-teal-600 text-white rounded disabled:bg-gray-400">Preview</button>
      </div>

      {busy && <p role="status" className="text-sm">{busy}</p>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

      {preview && preview.fileErrors.length > 0 && (
        <div role="alert" className="text-sm text-red-700"><p className="font-medium">{fileName} cannot be imported:</p>
          <ul className="list-disc pl-5">{preview.fileErrors.map((e) => <li key={e}>{e}</li>)}</ul></div>
      )}

      {summary && (
        <div className="space-y-2">
          <p className="text-sm" role="status">
            {fileName}: {summary.create} new · {summary.update} to update · {summary.unchanged} unchanged · {summary.error} with errors · {summary.duplicate} duplicate
            {failedLinks ? ` · ${failedLinks} calendar link${failedLinks === 1 ? "" : "s"} failed` : ""}. {done ? "Import finished." : "Nothing has been saved yet."}
          </p>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <caption className="sr-only">Rows in {fileName}</caption>
              <thead><tr className="text-left text-gray-500"><th scope="col" className="py-1 pr-2">Row</th><th scope="col">Result</th><th scope="col">Unit</th><th scope="col">Address</th><th scope="col">Details</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.row} className="border-t align-top">
                    <td className="py-1 pr-2">{r.row}</td>
                    <td className="pr-2 whitespace-nowrap">
                      <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${OUTCOME[r.outcome].style}`}>{OUTCOME[r.outcome].label}</span>
                      {r.applied && <span className="block text-xs text-gray-600">{r.applied}{r.setupStatus ? ` · ${SETUP[r.setupStatus] ?? r.setupStatus}` : ""}</span>}
                    </td>
                    <td className="pr-2">{[r.buildingLabel, r.unitLabel].filter(Boolean).join(" ") || "—"}{r.externalUnitId && <span className="block text-xs text-gray-500">ID {r.externalUnitId}</span>}</td>
                    <td className="pr-2">{r.address ?? "—"}</td>
                    <td>
                      {r.messages.map((m) => <span key={m} className="block">{m}</span>)}
                      {r.feedCheck && <span className={`block ${r.feed ? (r.feed.ok ? "text-green-800" : "text-red-700") : "text-gray-500"}`}>{r.feed ? r.feed.message : "Calendar link not checked yet."}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(preview.notInFile?.length ?? 0) > 0 && (
            <details className="text-sm"><summary className="cursor-pointer">{preview.notInFile!.length} existing unit{preview.notInFile!.length === 1 ? " is" : "s are"} not in this file (kept; import never deletes)</summary>
              <ul className="list-disc pl-5">{preview.notInFile!.map((u) => <li key={u.propertyId}>{u.label}</li>)}</ul></details>
          )}
          <div className="flex flex-wrap gap-3 items-center">
            {!done && (
              <button type="button" disabled={!!busy || pendingChecks || toWrite === 0} onClick={() => void runImport()} className="px-3 py-2 bg-teal-600 text-white rounded text-sm disabled:bg-gray-400">
                {toWrite === 0 ? "Nothing to import" : `Import ${toWrite} row${toWrite === 1 ? "" : "s"}`}
              </button>
            )}
            {pendingChecks && !busy && preview.batchId && (
              <button type="button" className="text-sm text-teal-700 underline" onClick={() => { setBusy("Checking calendar links…"); runFeedChecks(preview.batchId!, rows.filter((r) => r.feedCheck && !r.feed).map((r) => r.row)).catch((e) => setError(e instanceof Error ? e.message : "Check failed")).finally(() => setBusy(null)); }}>Check remaining calendar links</button>
            )}
            {done && preview.batchId && <a className="text-sm text-teal-700 underline" href={`/api/admin/portfolio/units/import/${preview.batchId}/results`} download>Download results (CSV)</a>}
          </div>
          {(summary.error > 0 || summary.duplicate > 0 || failedLinks > 0) && !done && (
            <p className="text-sm text-gray-600">Rows with errors are skipped. Fix them in the file and import it again later: rows already imported show as unchanged.</p>
          )}
        </div>
      )}

      {(recent.data?.imports.length ?? 0) > 0 && (
        <details className="text-sm"><summary className="cursor-pointer">Recent imports</summary>
          <ul className="space-y-1 mt-1">
            {recent.data!.imports.map((b) => (
              <li key={b.id}>{new Date(b.createdAt).toLocaleString("en-US", { timeZone: "America/New_York" })} · {b.rowCount} rows · {b.state}
                {b.state === "committed" && <> · {b.created} created, {b.updated} updated, {b.unchanged} unchanged, {b.errors} not imported · <a className="text-teal-700 underline" href={`/api/admin/portfolio/units/import/${b.id}/results`} download>results</a></>}
              </li>
            ))}
          </ul></details>
      )}
    </section>
  );
}

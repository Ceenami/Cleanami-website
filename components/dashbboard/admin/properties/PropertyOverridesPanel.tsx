"use client";

import { useCallback, useEffect, useState } from "react";
import { BadgeDollarSign } from "lucide-react";
import { Card } from "./Card";

type Line = { component: string; label: string; cents: number; source: string };
type PriceSummary = {
  refusal: string | null; mode: string | null; lines: Line[]; replaced: Line[];
  ignored: { component: string; why: string }[]; amountCents: number | null; waived: boolean;
};
type PriceRow = {
  id: string; scope: string; job_id: string | null; component: string; amount_cents: number; reason: string;
  effective_from: string; source: string; created_by: string; created_at: string; revoked_at: string | null;
  revoke_reason: string | null; clean_day: string | null; locked: boolean | null;
};
type PayRow = {
  id: string; scope: string; job_id: string | null; cleaner_name: string | null; amount_cents: number; reason: string;
  engine_pay_cents: number | null; approver_role: string; created_at: string; revoked_at: string | null;
  revoke_reason: string | null; clean_day: string | null;
};
type Clean = { id: string; status: string; starts_at: string | null; price_locked: boolean | null; cleaners: string | null };
type Cleaner = { id: string; full_name: string; hourly_rate_cents: number | null; on_roster: boolean };
type PayPreview = {
  engineBasePayCents: number | null; overrideBasePayCents: number; needsSuperAdmin: boolean; workingCleaners: number;
  expectedHours?: number | null; hoursBasis?: "clean" | "unit_estimate" | null;
  engineTotalCents?: number | null; overrideTotalCents?: number | null;
  customerPriceCents: number | null; customerPriceSource: string; estimatedCardFeeCents: number | null;
  contributionEngineCents: number | null; contributionOverrideCents: number | null; note: string;
};

const COMPONENTS = [
  ["base", "Base clean"], ["pet", "Pet fee"], ["laundry", "Laundry"], ["hot_tub_service", "Hot-tub service"],
  ["hot_tub_drain", "Hot-tub drain"], ["job_total", "Whole-clean total (one clean only)"],
] as const;
const money = (c: number | null | undefined) => (c == null ? "—" : `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toFixed(2)}`);
const toCents = (v: string) => (/^\d+(\.\d{1,2})?$/.test(v.trim()) ? Math.round(Number(v) * 100) : NaN);
const STATUS: Record<string, string> = { unassigned: "unassigned", assigned: "assigned", "in-progress": "in progress" };
const cleanLabel = (c: Clean) => [
  c.starts_at
    ? new Date(c.starts_at).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " ET"
    : "No start time",
  STATUS[c.status] ?? c.status,
  c.cleaners,
].filter(Boolean).join(" · ");
const cleanerLabel = (c: Cleaner) => `${c.full_name}${c.hourly_rate_cents ? ` ($${(c.hourly_rate_cents / 100).toFixed(2)}/h)` : ""}`;
const todayEastern = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Request failed");
  return json as T;
}

function Lines({ title, s }: { title: string; s: PriceSummary }) {
  return (
    <div className="rounded border p-3 text-sm">
      <div className="mb-1 font-medium">{title}</div>
      {s.refusal ? <p className="text-red-700">{s.refusal}</p> : (
        <>
          <ul className="space-y-0.5">
            {s.lines.map((l, i) => (
              <li key={i} className="flex justify-between gap-2">
                <span>{l.label}{l.source !== "engine" && <span className="ml-1 text-xs text-amber-700">({l.source.replace("_", " ")})</span>}</span>
                <span className="tabular-nums">{money(l.cents)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-1 flex justify-between border-t pt-1 font-semibold">
            <span>{s.waived ? "Charge (no payment taken)" : "Charge"}</span><span className="tabular-nums">{money(s.amountCents)}</span>
          </div>
          {s.ignored.length > 0 && <p className="mt-1 text-xs text-gray-500">Not applied: {s.ignored.map((i) => `${i.component} (${i.why})`).join("; ")}</p>}
        </>
      )}
    </div>
  );
}

/** 3B M3 FR-A9.2 / FR-A9.6: unit and clean overrides for price and cleaner pay. */
export const PropertyOverridesPanel = ({ propertyId }: { propertyId: string }) => {
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [current, setCurrent] = useState<PriceSummary | null>(null);
  const [pays, setPays] = useState<PayRow[]>([]);
  const [cleans, setCleans] = useState<Clean[]>([]);
  const [cleaners, setCleaners] = useState<Cleaner[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [p, setP] = useState({ jobId: "", component: "base", amount: "", effectiveFrom: todayEastern(), reason: "" });
  const [pPreview, setPPreview] = useState<{ before: PriceSummary; after: PriceSummary; requestId: string; key: string } | null>(null);
  const [y, setY] = useState({ jobId: "", cleanerId: "", amount: "", reason: "" });
  const [yPreview, setYPreview] = useState<(PayPreview & { requestId: string; key: string }) | null>(null);

  // Price and pay load independently (sequentially), so one failing list never hides the other.
  const load = useCallback(async () => {
    const failed: string[] = [];
    try {
      const price = await call<{ overrides: PriceRow[]; current: PriceSummary; cleans?: Clean[] }>(`/api/admin/price-overrides?propertyId=${propertyId}`);
      setPrices(price.overrides); setCurrent(price.current); setCleans(price.cleans ?? []);
    } catch (e) { failed.push(`Price overrides: ${e instanceof Error ? e.message : "could not load"}`); }
    try {
      const pay = await call<{ overrides: PayRow[]; cleaners?: Cleaner[] }>(`/api/admin/pay-overrides?propertyId=${propertyId}`);
      setPays(pay.overrides); setCleaners(pay.cleaners ?? []);
    } catch (e) { failed.push(`Pay overrides: ${e instanceof Error ? e.message : "could not load"}`); }
    if (failed.length) setError(failed.join(" "));
  }, [propertyId]);
  useEffect(() => { void load(); }, [load]);

  const priceBody = () => {
    const amountCents = toCents(p.amount);
    if (Number.isNaN(amountCents)) throw new Error("Enter a dollar amount like 120 or 120.50 (0 waives the charge).");
    const jobId = p.jobId || null;
    if (!jobId && p.component === "job_total") throw new Error("A whole-clean total is for one clean: choose the clean first.");
    return { propertyId, jobId, component: p.component, amountCents, effectiveFrom: jobId ? null : p.effectiveFrom };
  };
  const payBody = () => {
    const amountCents = toCents(y.amount);
    if (Number.isNaN(amountCents)) throw new Error("Enter a dollar amount like 60 or 60.50.");
    return { propertyId, jobId: y.jobId || null, cleanerId: y.cleanerId || null, amountCents };
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setMessage(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  };

  const previewPrice = () => run(async () => {
    const body = priceBody();
    const r = await call<{ before: PriceSummary; after: PriceSummary }>("/api/admin/price-overrides", { action: "preview", ...body });
    setPPreview({ ...r, requestId: crypto.randomUUID(), key: JSON.stringify(body) });
  });
  const savePrice = () => run(async () => {
    const body = priceBody();
    if (!pPreview || pPreview.key !== JSON.stringify(body)) throw new Error("Preview the change first.");
    await call("/api/admin/price-overrides", { action: "create", ...body, reason: p.reason, requestId: pPreview.requestId });
    setPPreview(null); setP({ ...p, amount: "", reason: "" }); setMessage("Price override saved."); await load();
  });
  const previewPay = () => run(async () => {
    const body = payBody();
    const r = await call<PayPreview>("/api/admin/pay-overrides", { action: "preview", ...body });
    setYPreview({ ...r, requestId: crypto.randomUUID(), key: JSON.stringify(body) });
  });
  const savePay = () => run(async () => {
    const body = payBody();
    if (!yPreview || yPreview.key !== JSON.stringify(body)) throw new Error("Preview the change first.");
    await call("/api/admin/pay-overrides", { action: "create", ...body, reason: y.reason, requestId: yPreview.requestId });
    setYPreview(null); setY({ ...y, amount: "", reason: "" }); setMessage("Pay override saved."); await load();
  });
  const revoke = (kind: "price" | "pay", id: string) => run(async () => {
    const reason = window.prompt("Reason for revoking this override (at least 5 characters):")?.trim();
    if (!reason) return;
    await call(`/api/admin/${kind}-overrides/${id}`, { action: "revoke", reason, requestId: crypto.randomUUID() });
    setMessage("Override revoked."); await load();
  });

  const input = "w-full rounded border px-2 py-1 text-sm";
  return (
    <Card icon={<BadgeDollarSign />} title="Price and pay overrides">
      {error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      {message && <p className="rounded bg-green-50 p-2 text-sm text-green-700">{message}</p>}
      {current && <Lines title="Per-clean price today" s={current} />}

      <section className="space-y-2">
        <h4 className="font-medium">Customer price override</h4>
        <p className="text-xs text-gray-500">Overrides replace the named item exactly; a base override removes the term discount. Choose &quot;Whole unit&quot; to change every clean from a date, or one clean to change only that clean. $0 waives the charge. Cleaner pay is not changed.</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="text-sm sm:col-span-2">Applies to
            <select className={input} value={p.jobId} onChange={(e) => { setP({ ...p, jobId: e.target.value }); setPPreview(null); }}>
              <option value="">Whole unit (every clean from a date)</option>
              {cleans.map((c) => <option key={c.id} value={c.id} disabled={!!c.price_locked}>{cleanLabel(c)}{c.price_locked ? " · price locked" : ""}</option>)}
            </select>
            {cleans.length === 0 && <span className="text-xs text-gray-500">No upcoming cleans on this unit.</span>}
          </label>
          <label className="text-sm">Item<select className={input} value={p.component} onChange={(e) => setP({ ...p, component: e.target.value })}>
            {COMPONENTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label className="text-sm">Amount ($)<input className={input} inputMode="decimal" value={p.amount} onChange={(e) => setP({ ...p, amount: e.target.value })} /></label>
          {!p.jobId.trim() && <label className="text-sm">Effective from (Eastern)<input type="date" className={input} value={p.effectiveFrom} onChange={(e) => setP({ ...p, effectiveFrom: e.target.value })} /></label>}
        </div>
        <label className="block text-sm">Reason<textarea className={input} rows={2} value={p.reason} onChange={(e) => setP({ ...p, reason: e.target.value })} /></label>
        {pPreview && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2"><Lines title="Now" s={pPreview.before} /><Lines title="With this override" s={pPreview.after} /></div>}
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={previewPrice} className="rounded border px-3 py-1 text-sm">Preview</button>
          <button type="button" disabled={busy || !pPreview || p.reason.trim().length < 5} onClick={savePrice} className="rounded bg-teal-600 px-3 py-1 text-sm text-white disabled:opacity-50">Save price override</button>
        </div>
        <ul className="divide-y text-sm">
          {prices.map((o) => (
            <li key={o.id} className={`py-1 ${o.revoked_at ? "text-gray-400 line-through" : ""}`}>
              {o.scope === "job" ? `Clean ${o.clean_day ?? o.job_id}` : `Unit from ${o.effective_from}`} · {o.component.replace(/_/g, " ")} {money(o.amount_cents)}
              {o.source === "cutover" && " (cutover)"} · {o.reason}
              {!o.revoked_at && !(o.scope === "job" && o.locked) && <button type="button" className="ml-2 text-xs text-red-700 underline" onClick={() => revoke("price", o.id)}>Revoke</button>}
              {o.scope === "job" && o.locked && !o.revoked_at && <span className="ml-2 text-xs text-gray-500">price is locked</span>}
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2 border-t pt-3">
        <h4 className="font-medium">Cleaner pay override</h4>
        <p className="text-xs text-gray-500">Replaces base pay for working cleaners (bonuses still apply; lateness deducts from it). Frozen when a cleaner is assigned, so it reaches cleans assigned after it is saved. A whole-unit override, or pay above the engine amount, needs a Super Admin. The customer price is not changed.</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="text-sm">Applies to
            <select className={input} value={y.jobId} onChange={(e) => { setY({ ...y, jobId: e.target.value }); setYPreview(null); }}>
              <option value="">Whole unit (every clean)</option>
              {cleans.map((c) => <option key={c.id} value={c.id}>{cleanLabel(c)}</option>)}
            </select>
          </label>
          <label className="text-sm">Cleaner
            <select className={input} value={y.cleanerId} onChange={(e) => { setY({ ...y, cleanerId: e.target.value }); setYPreview(null); }}>
              <option value="">Any cleaner</option>
              {cleaners.some((c) => c.on_roster) && (
                <optgroup label="This unit's cleaners">{cleaners.filter((c) => c.on_roster).map((c) => <option key={c.id} value={c.id}>{cleanerLabel(c)}</option>)}</optgroup>
              )}
              {cleaners.some((c) => !c.on_roster) && (
                <optgroup label="Other cleaners">{cleaners.filter((c) => !c.on_roster).map((c) => <option key={c.id} value={c.id}>{cleanerLabel(c)}</option>)}</optgroup>
              )}
            </select>
          </label>
          <label className="text-sm">Base pay ($)<input className={input} inputMode="decimal" value={y.amount} onChange={(e) => setY({ ...y, amount: e.target.value })} /></label>
        </div>
        <label className="block text-sm">Reason<textarea className={input} rows={2} value={y.reason} onChange={(e) => setY({ ...y, reason: e.target.value })} /></label>
        {yPreview && (
          <table className="w-full text-sm">
            <tbody>
              {yPreview.hoursBasis === "unit_estimate" && (
                <tr><td colSpan={2} className="pb-1 text-xs text-amber-800">
                  Based on today&apos;s per-clean estimate for this unit (a standard clean, no hot-tub drain). A clean&apos;s
                  own hours can differ; choose a clean above to see its exact figures.
                </td></tr>
              )}
              <tr><td>Expected hours per cleaner</td><td className="text-right tabular-nums">{yPreview.expectedHours == null ? "—" : `${yPreview.expectedHours} h`}</td></tr>
              <tr><td>Engine base pay / cleaner (lowest rate it reaches)</td><td className="text-right tabular-nums">{money(yPreview.engineBasePayCents)}</td></tr>
              <tr><td>Override base pay / cleaner</td><td className="text-right tabular-nums">{money(yPreview.overrideBasePayCents)}</td></tr>
              <tr><td>Base pay, all working cleaners (engine → override)</td><td className="text-right tabular-nums">{money(yPreview.engineTotalCents ?? null)} → {money(yPreview.overrideTotalCents ?? null)}</td></tr>
              <tr><td>Customer price ({yPreview.customerPriceSource})</td><td className="text-right tabular-nums">{money(yPreview.customerPriceCents)}</td></tr>
              <tr><td>Estimated card fee (2.9% + $0.30)</td><td className="text-right tabular-nums">{money(yPreview.estimatedCardFeeCents)}</td></tr>
              <tr><td>Contribution with engine pay ({yPreview.workingCleaners} cleaner{yPreview.workingCleaners === 1 ? "" : "s"})</td><td className="text-right tabular-nums">{money(yPreview.contributionEngineCents)}</td></tr>
              <tr className="font-semibold"><td>Contribution with override</td><td className="text-right tabular-nums">{money(yPreview.contributionOverrideCents)}</td></tr>
              <tr><td colSpan={2} className="text-xs text-gray-500">{yPreview.needsSuperAdmin ? "Needs a Super Admin. " : ""}{yPreview.note}</td></tr>
            </tbody>
          </table>
        )}
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={previewPay} className="rounded border px-3 py-1 text-sm">Preview</button>
          <button type="button" disabled={busy || !yPreview || y.reason.trim().length < 5} onClick={savePay} className="rounded bg-teal-600 px-3 py-1 text-sm text-white disabled:opacity-50">Save pay override</button>
        </div>
        <ul className="divide-y text-sm">
          {pays.map((o) => (
            <li key={o.id} className={`py-1 ${o.revoked_at ? "text-gray-400 line-through" : ""}`}>
              {o.scope === "job" ? `Clean ${o.clean_day ?? o.job_id}` : "Whole unit"}{o.cleaner_name ? ` · ${o.cleaner_name}` : " · any cleaner"} · {money(o.amount_cents)}
              {o.engine_pay_cents != null && ` (engine ${money(o.engine_pay_cents)})`} · {o.approver_role.replace("_", " ")} · {o.reason}
              {!o.revoked_at && <button type="button" className="ml-2 text-xs text-red-700 underline" onClick={() => revoke("pay", o.id)}>Revoke</button>}
            </li>
          ))}
        </ul>
      </section>
    </Card>
  );
};

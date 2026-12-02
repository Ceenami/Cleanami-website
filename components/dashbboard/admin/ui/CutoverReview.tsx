"use client";

import { useCallback, useEffect, useState } from "react";

type Unit = {
  propertyId: string; address: string; unitLabel: string | null; legacyCents: number; acceptedCutovers: number;
  earliestEffective: string; oldPerCleanCents?: number | null; newPerCleanCents?: number | null;
  differenceCents?: number | null; keepTotalBaseCents?: number | null;
  addOnLines?: { label: string; cents: number }[]; refusal?: string | null;
};
const money = (c: number | null | undefined) => (c == null ? "—" : `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toFixed(2)}`);

/**
 * 3B M3 FR-A9.5: units still on the old all-in custom price, with what the new
 * base-only rule would charge. Owner (2 Dec): no existing customer's price changes
 * until the client confirms in writing; accepting needs a Super Admin and that
 * confirmation reference (both enforced in SQL), effective at least 7 days out.
 */
export function CutoverReview() {
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [superAdmin, setSuperAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState({ base: "", effectiveFrom: "", confirmation: "", reason: "" });
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/overrides/cutover", { cache: "no-store" });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { setError(json.error ?? "Could not load the review"); return; }
    setUnits(json.units); setSuperAdmin(!!json.superAdmin);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const start = (u: Unit, base: number) => {
    setOpen(u.propertyId); setRequestId(crypto.randomUUID()); setError(null);
    setForm({ base: (base / 100).toFixed(2), effectiveFrom: u.earliestEffective, confirmation: "", reason: "" });
  };
  const accept = async (u: Unit) => {
    setBusy(true); setError(null);
    try {
      const baseCents = Math.round(Number(form.base) * 100);
      if (!/^\d+(\.\d{1,2})?$/.test(form.base.trim())) throw new Error("Enter the new base price in dollars.");
      if (!window.confirm(`Change ${u.address} to a base price of ${money(baseCents)} from ${form.effectiveFrom}? The customer is emailed now.`)) return;
      const res = await fetch("/api/admin/overrides/cutover", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept", propertyId: u.propertyId, baseCents, effectiveFrom: form.effectiveFrom,
          clientConfirmation: form.confirmation, reason: form.reason, requestId }) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Could not accept");
      setOpen(null); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not accept"); } finally { setBusy(false); }
  };

  const input = "w-full rounded border px-2 py-1 text-sm";
  return (
    <div>
      <h2 className="mb-2 text-xl font-semibold text-gray-900">Existing custom prices (cutover review)</h2>
      <p className="mb-4 text-sm text-gray-600">
        These units still use an old all-in custom price, which keeps applying unchanged. Under the new rule a custom
        price is the base only and add-ons are charged on top. Nothing changes until a Super Admin accepts a unit with the
        client&apos;s written confirmation; the customer is then emailed and the new price starts no sooner than 7 days later.
        Cleans already billed keep their price.
      </p>
      {error && <p className="mb-2 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      {units === null ? <p className="text-sm text-gray-500">Loading…</p> : units.length === 0 ? (
        <p className="text-sm text-gray-500">No units have an old custom price.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg bg-white shadow-md">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500">
              <tr><th className="px-4 py-2">Unit</th><th className="px-4 py-2">Old per clean</th><th className="px-4 py-2">New per clean</th>
                <th className="px-4 py-2">Difference</th><th className="px-4 py-2">Base that keeps the total</th><th className="px-4 py-2" /></tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {units.map((u) => (
                <tr key={u.propertyId} className="align-top">
                  <td className="px-4 py-2">{u.address}{u.unitLabel ? ` · ${u.unitLabel}` : ""}{u.acceptedCutovers > 0 && <div className="text-xs text-green-700">Cutover accepted</div>}</td>
                  {u.refusal ? <td colSpan={4} className="px-4 py-2 text-red-700">{u.refusal}</td> : (<>
                    <td className="px-4 py-2 tabular-nums">{money(u.oldPerCleanCents)}</td>
                    <td className="px-4 py-2 tabular-nums">{money(u.newPerCleanCents)}
                      {!!u.addOnLines?.length && <div className="text-xs text-gray-500">{u.addOnLines.map((l) => `${l.label} ${money(l.cents)}`).join(", ")}</div>}</td>
                    <td className="px-4 py-2 tabular-nums">{money(u.differenceCents)}</td>
                    <td className="px-4 py-2 tabular-nums">{money(u.keepTotalBaseCents)}</td>
                  </>)}
                  <td className="px-4 py-2">
                    {superAdmin && !u.refusal && u.acceptedCutovers === 0 && (open === u.propertyId ? (
                      <div className="w-72 space-y-1">
                        <label className="block">New base ($)<input className={input} value={form.base} onChange={(e) => setForm({ ...form, base: e.target.value })} /></label>
                        <div className="flex gap-1 text-xs">
                          <button type="button" className="underline" onClick={() => setForm({ ...form, base: (u.legacyCents / 100).toFixed(2) })}>Accept as base</button>
                          {u.keepTotalBaseCents != null && <button type="button" className="underline" onClick={() => setForm({ ...form, base: (u.keepTotalBaseCents! / 100).toFixed(2) })}>Adjust to keep total</button>}
                        </div>
                        <label className="block">Effective from<input type="date" min={u.earliestEffective} className={input} value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} /></label>
                        <label className="block">Client written confirmation (reference)<input className={input} value={form.confirmation} onChange={(e) => setForm({ ...form, confirmation: e.target.value })} /></label>
                        <label className="block">Reason<input className={input} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
                        <div className="flex gap-2 pt-1">
                          <button type="button" disabled={busy || form.confirmation.trim().length < 5 || form.reason.trim().length < 5} onClick={() => accept(u)} className="rounded bg-teal-600 px-2 py-1 text-white disabled:opacity-50">Accept</button>
                          <button type="button" onClick={() => setOpen(null)} className="rounded border px-2 py-1">Cancel</button>
                        </div>
                      </div>
                    ) : <button type="button" className="rounded border px-2 py-1" onClick={() => start(u, u.legacyCents)}>Review</button>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Elements } from "@stripe/react-stripe-js";
import { getStripe } from "@/lib/stripe/client";
import { CheckoutForm } from "@/components/customers/cta-booking-button/CheckoutForm";
import { LATER_UNIT_CONSENT, RENTAL_FIRST_CLEAN_CONSENT } from "@/lib/billing/rental-consent";

/**
 * Phase 3B M1 customer portfolio (FR-A2.4, FR-A2.8-A2.10). Client-only: it reads
 * the session-scoped /api/customer/units and nothing is prefetched on the server
 * (T-06/20). Shows each unit's status and missing details; activates ready units.
 */
type Unit = { id: string; address: string; buildingLabel: string | null; unitLabel: string | null; setupStatus: string; missing: string[]; canActivate: boolean; syncError?: boolean };
type Portfolio = { unitCount: number; activationKind: "first" | "later" | "review"; buildings: { buildingLabel: string | null; unitCount: number; units: Unit[] }[] };

const STATUS: Record<string, string> = { draft: "Draft", needs_details: "Needs details", ready: "Ready to activate", active: "Active", archived: "Archived" };
const unitName = (u: Unit) => [u.unitLabel && `Unit ${u.unitLabel}`, u.address].filter(Boolean).join(" · ");

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export function PortfolioUnits() {
  const queries = useQueryClient();
  const { data, isLoading, error } = useQuery<Portfolio>({
    queryKey: ["customer-units"],
    queryFn: async () => { const r = await fetch("/api/customer/units", { cache: "no-store" }); if (!r.ok) throw new Error("Could not load your units"); return r.json(); },
  });
  if (isLoading) return <p className="text-sm text-gray-500">Loading your units…</p>;
  if (error || !data) return <p className="text-sm text-red-600">Could not load your units.</p>;
  if (!data.unitCount && !data.buildings.length) return null;
  const refresh = () => Promise.all([queries.invalidateQueries({ queryKey: ["customer-units"] }), queries.invalidateQueries({ queryKey: ["properties"] })]);
  const activatable = data.buildings.flatMap((b) => b.units).filter((u) => u.canActivate);

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-6" aria-labelledby="units-heading">
      <div>
        <h2 id="units-heading" className="text-xl font-semibold text-gray-900">Your rental units</h2>
        <p className="text-sm text-gray-600">{data.unitCount} unit{data.unitCount === 1 ? "" : "s"}</p>
      </div>
      {data.buildings.map((b) => (
        <div key={b.buildingLabel ?? "none"}>
          <h3 className="font-medium text-gray-800">{b.buildingLabel ?? "Other properties"} <span className="text-sm text-gray-500">({b.unitCount})</span></h3>
          <ul className="mt-2 divide-y divide-gray-100">
            {b.units.map((u) => (
              <li key={u.id} className="py-2 text-sm">
                <div className="flex justify-between gap-4"><span>{unitName(u)}</span><span className="font-medium">{STATUS[u.setupStatus] ?? u.setupStatus}</span></div>
                {u.missing.length > 0 && <p className="text-amber-700">Missing: {u.missing.join(", ")}</p>}
                {u.syncError && <p className="text-red-700">Sync Error: we could not read this unit&apos;s calendar. Your scheduled cleans are kept; nothing is canceled until it syncs again.</p>}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {activatable.length > 0 && data.activationKind === "later" && <ActivateLater units={activatable} onDone={refresh} />}
      {activatable.length > 0 && data.activationKind === "first" && <ActivateFirst units={activatable} onDone={refresh} />}
      {activatable.length > 0 && data.activationKind === "review" && (
        <p className="text-sm text-gray-700">Your first rental was set up before our current payment terms. Contact CleanNami and we will activate these units with you.</p>
      )}
    </section>
  );
}

function TermSelect({ value, onChange, id }: { value: number; onChange: (n: number) => void; id: string }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(Number(e.target.value))} className="border rounded px-2 py-1 text-sm">
      {[1, 2, 3, 4, 5, 6].map((m) => <option key={m} value={m}>{m} month{m > 1 ? "s" : ""}</option>)}
    </select>
  );
}

function ActivateLater({ units, onDone }: { units: Unit[]; onDone: () => Promise<unknown> }) {
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [accepted, setAccepted] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const selected = Object.entries(chosen);
  const submit = async () => {
    setBusy(true); setMessage(null);
    try {
      // Same request ID on retry: a lost response never activates twice.
      const r = await postJson("/api/customer/units/activate", { units: selected.map(([propertyId, subscriptionMonths]) => ({ propertyId, subscriptionMonths })), accepted: true, requestId });
      setMessage(`Activated ${r.subscriptionIds.length} unit${r.subscriptionIds.length === 1 ? "" : "s"}. No payment was taken.`);
      setChosen({}); setAccepted(false); setRequestId(crypto.randomUUID());
      await onDone();
    } catch (e) { setMessage(e instanceof Error ? e.message : "Activation failed"); }
    finally { setBusy(false); }
  };
  return (
    <div className="border-t pt-4 space-y-3">
      <h3 className="font-medium">Activate units on your saved card</h3>
      {units.map((u) => (
        <div key={u.id} className="flex items-center gap-3 text-sm">
          <input id={`act-${u.id}`} type="checkbox" checked={u.id in chosen} onChange={(e) => setChosen((c) => { const n = { ...c }; if (e.target.checked) n[u.id] = 3; else delete n[u.id]; return n; })} />
          <label htmlFor={`act-${u.id}`} className="flex-1">{unitName(u)}</label>
          {u.id in chosen && <><label htmlFor={`term-${u.id}`} className="sr-only">Term</label><TermSelect id={`term-${u.id}`} value={chosen[u.id]} onChange={(m) => setChosen((c) => ({ ...c, [u.id]: m }))} /></>}
        </div>
      ))}
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} /><span>{LATER_UNIT_CONSENT}</span></label>
      <button type="button" disabled={busy || !accepted || selected.length === 0} onClick={submit}
        className="px-4 py-2 bg-teal-600 text-white rounded disabled:bg-gray-400">{busy ? "Activating…" : `Activate ${selected.length || ""} unit${selected.length === 1 ? "" : "s"}`}</button>
      {message && <p role="status" className="text-sm">{message}</p>}
    </div>
  );
}

function ActivateFirst({ units, onDone }: { units: Unit[]; onDone: () => Promise<unknown> }) {
  const [unitId, setUnitId] = useState(units[0]?.id ?? "");
  const [months, setMonths] = useState(3);
  const [checkout, setCheckout] = useState<{ clientSecret: string; amountInCents: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const start = async () => {
    setBusy(true); setMessage(null);
    try { setCheckout(await postJson(`/api/customer/units/${unitId}/checkout`, { subscriptionMonths: months })); }
    catch (e) { setMessage(e instanceof Error ? e.message : "Could not start payment"); }
    finally { setBusy(false); }
  };
  const complete = async (paymentIntentId: string) => {
    setMessage("Payment received. Activating your unit…");
    try { await postJson(`/api/customer/units/${unitId}/complete`, { subscriptionMonths: months, paymentIntentId }); setCheckout(null); setMessage("Your unit is active."); await onDone(); }
    catch (e) { setMessage(`${e instanceof Error ? e.message : "Activation needs review"} Your payment is safe; do not pay again.`); }
  };
  return (
    <div className="border-t pt-4 space-y-3">
      <h3 className="font-medium">Activate your first unit</h3>
      <p className="text-sm text-gray-600">Your first unit includes the first-clean payment. Later units use the same card with no extra prepayment.</p>
      {!checkout ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label htmlFor="first-unit" className="sr-only">Unit</label>
          <select id="first-unit" value={unitId} onChange={(e) => setUnitId(e.target.value)} className="border rounded px-2 py-1">
            {units.map((u) => <option key={u.id} value={u.id}>{unitName(u)}</option>)}
          </select>
          <label htmlFor="first-term" className="sr-only">Term</label>
          <TermSelect id="first-term" value={months} onChange={setMonths} />
          <button type="button" onClick={start} disabled={busy || !unitId} className="px-4 py-2 bg-teal-600 text-white rounded disabled:bg-gray-400">{busy ? "Preparing…" : "Continue to payment"}</button>
        </div>
      ) : (
        <div className="max-w-md">
          <p className="text-sm mb-2">First-clean payment: ${(checkout.amountInCents / 100).toFixed(2)}</p>
          <Elements stripe={getStripe()} options={{ clientSecret: checkout.clientSecret }}>
            <CheckoutForm consentText={RENTAL_FIRST_CLEAN_CONSENT}
              beforeConfirm={async () => { await postJson("/api/payment/accept-rental-terms", { clientSecret: checkout.clientSecret, accepted: true }); }}
              onPaymentSuccess={(pi) => void complete(pi)} />
          </Elements>
        </div>
      )}
      {message && <p role="status" className="text-sm">{message}</p>}
    </div>
  );
}

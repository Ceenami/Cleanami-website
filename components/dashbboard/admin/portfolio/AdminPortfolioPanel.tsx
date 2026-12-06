"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CsvUnitImport } from "./CsvUnitImport";

/**
 * Phase 3B M1 admin portfolio panel (FR-A2.1-A2.8, FR-A2.13). Client-only, calls
 * admin-guarded APIs; nothing is prefetched into the shared [slug] SSR payload.
 * Functional by design (PRD scope control): tables and small forms.
 */
type Unit = { id: string; address: string; buildingLabel: string | null; unitLabel: string | null; externalUnitId: string | null;
  locationGroupId: string | null; setupStatus: string; missing: string[]; syncError?: boolean };
type Overview = { customer: { id: string; name: string; email: string; accountStatus: string; invitedAt: string | null };
  unitCount: number; buildings: { buildingLabel: string | null; units: Unit[] }[] };
type Group = { id: string; name: string; address: string; verifiedAt: string | null };

async function send(method: string, url: string, body: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}
const STATUS: Record<string, string> = { draft: "Draft", needs_details: "Needs details", ready: "Ready", active: "Active", archived: "Archived" };

export function AdminPortfolioPanel({ customerId }: { customerId: string }) {
  const queries = useQueryClient();
  const key = ["admin-portfolio", customerId];
  const { data } = useQuery<Overview>({ queryKey: key, queryFn: async () => { const r = await fetch(`/api/admin/portfolio/customers/${customerId}`, { cache: "no-store" }); if (!r.ok) throw new Error("load"); return r.json(); } });
  const { data: groupData } = useQuery<{ groups: Group[] }>({ queryKey: ["admin-location-groups"], queryFn: async () => (await fetch("/api/admin/portfolio/location-groups", { cache: "no-store" })).json() });
  const [message, setMessage] = useState<string | null>(null);
  const refresh = () => Promise.all([queries.invalidateQueries({ queryKey: key }), queries.invalidateQueries({ queryKey: ["admin-location-groups"] })]);
  const act = async (fn: () => Promise<string>) => { setMessage(null); try { setMessage(await fn()); await refresh(); } catch (e) { setMessage(e instanceof Error ? e.message : "Failed"); } };
  if (!data) return null;
  const groups = groupData?.groups ?? [];
  const c = data.customer;

  return (
    <section className="bg-white p-6 rounded-lg shadow-md space-y-6" aria-labelledby="portfolio-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="portfolio-heading" className="font-semibold text-lg">Portfolio</h2>
          <p className="text-sm text-gray-600">Account: <strong>{c.accountStatus}</strong>{c.invitedAt ? ` · invited ${new Date(c.invitedAt).toLocaleDateString()}` : ""} · {data.unitCount} unit{data.unitCount === 1 ? "" : "s"}</p>
          <Link className="text-sm text-teal-700 underline" href={`/admin/job-oversight?view=calendar&customer=${customerId}`}>Open this portfolio&apos;s calendar</Link>
        </div>
        {(c.accountStatus === "draft" || c.accountStatus === "invited") && (
          <button type="button" className="px-3 py-2 bg-teal-600 text-white rounded text-sm" onClick={() => act(async () => {
            const r = await send("POST", `/api/admin/portfolio/customers/${customerId}/invite`, { requestId: crypto.randomUUID() });
            return r.emailSent === false ? `Status updated, but the login email failed: ${r.error ?? "retry with Resend"}` : c.accountStatus === "draft" ? "Invitation sent." : "Invitation resent.";
          })}>{c.accountStatus === "draft" ? "Invite to portal" : "Resend invite"}</button>
        )}
      </div>

      <table className="min-w-full text-sm">
        <thead><tr className="text-left text-gray-500"><th className="py-1">Building</th><th>Unit</th><th>Address</th><th>Status</th><th>Missing</th><th>Group</th><th className="sr-only">Actions</th></tr></thead>
        <tbody>
          {data.buildings.flatMap((b) => b.units).map((u) => (
            <tr key={u.id} className="border-t align-top">
              <td className="py-2">{u.buildingLabel ?? "—"}</td><td>{u.unitLabel ?? "—"}</td><td>{u.address}</td>
              <td>{STATUS[u.setupStatus] ?? u.setupStatus}{u.syncError && <span className="block text-red-700">Sync Error</span>}</td>
              <td className="text-amber-700">{u.missing.join(", ") || "—"}</td>
              <td>
                <label className="sr-only" htmlFor={`grp-${u.id}`}>Location group</label>
                <select id={`grp-${u.id}`} value={u.locationGroupId ?? ""} disabled={u.setupStatus === "archived"} className="border rounded px-1"
                  onChange={(e) => act(async () => { await send("PATCH", `/api/admin/portfolio/units/${u.id}`, { locationGroupId: e.target.value || null, requestId: crypto.randomUUID() }); return "Group updated."; })}>
                  <option value="">None</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}{g.verifiedAt ? " ✓" : ""}</option>)}
                </select>
              </td>
              <td className="space-x-2 whitespace-nowrap">
                <Link className="text-teal-700 underline" href={`/admin/properties/${u.id}`}>Details</Link>
                {(u.setupStatus === "active" || u.setupStatus === "ready") && (
                  <button type="button" className="text-red-700 underline" onClick={async () => {
                    // AC-18: show the counts before the admin confirms.
                    const preview = await fetch(`/api/admin/portfolio/units/${u.id}/archive`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
                    if (!preview || preview.error) { setMessage(preview?.error ?? "Could not check this unit's future cleans."); return; }
                    const warning = `This unit has ${preview.futureJobs} future clean(s): ${preview.willCancel} unassigned will be canceled (customer notified), ${preview.needDecision} need your decision afterwards.${preview.unusedPrepayment ? " Its unused prepayment will be held for review." : ""} History is kept.`;
                    const reason = window.prompt(`${warning}\n\nWhy is this unit being archived? (shown in the audit log)`);
                    if (!reason) return;
                    void act(async () => {
                      const r = await send("POST", `/api/admin/portfolio/units/${u.id}/archive`, { reason, requestId: crypto.randomUUID() });
                      const review = r.reviewJobs.length ? ` ${r.reviewJobs.length} future clean(s) need your decision: ${r.reviewJobs.map((j: { checkInTime: string; why: string }) => `${new Date(j.checkInTime).toLocaleDateString()} (${j.why})`).join("; ")}. Archive again after resolving them to end the subscription.` : "";
                      return `Archived. ${r.canceledJobIds.length} unassigned clean(s) canceled.${review}${r.heldEntitlementIds.length ? " Unused prepayment is held for your review." : ""}`;
                    });
                  }}>Archive</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <AddUnit customerId={customerId} groups={groups} onDone={(m) => { setMessage(m); void refresh(); }} />
      <CsvUnitImport customerId={customerId} onImported={() => void refresh()} />
      <Groups groups={groups} onAct={act} />
      {message && <p role="status" className="text-sm">{message}</p>}
    </section>
  );
}

function AddUnit({ customerId, groups, onDone }: { customerId: string; groups: Group[]; onDone: (m: string) => void }) {
  const [form, setForm] = useState({ address: "", buildingLabel: "", unitLabel: "", externalUnitId: "", locationGroupId: "" });
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const field = (k: keyof typeof form, label: string) => (
    <label className="text-sm flex flex-col">{label}<input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} className="border rounded px-2 py-1" /></label>
  );
  return (
    <form className="border-t pt-4 space-y-2" onSubmit={async (e) => {
      e.preventDefault(); setError(null);
      try {
        const r = await send("POST", "/api/admin/portfolio/units", { customerId, address: form.address, buildingLabel: form.buildingLabel || null,
          unitLabel: form.unitLabel || null, externalUnitId: form.externalUnitId || null, locationGroupId: form.locationGroupId || null, requestId });
        setForm({ address: "", buildingLabel: "", unitLabel: "", externalUnitId: "", locationGroupId: "" }); setRequestId(crypto.randomUUID());
        onDone(`Unit added (${r.setupStatus === "ready" ? "ready" : "needs details"}). Open Details to fill in its facts.`);
      } catch (err) { setError(err instanceof Error ? err.message : "Could not add unit"); }
    }}>
      <h3 className="font-medium">Add a unit</h3>
      <div className="grid grid-cols-1 md:grid-cols-5 gap-2">
        {field("address", "Address")}{field("buildingLabel", "Building")}{field("unitLabel", "Unit number")}{field("externalUnitId", "Unit ID")}
        <label className="text-sm flex flex-col">Group<select value={form.locationGroupId} onChange={(e) => setForm({ ...form, locationGroupId: e.target.value })} className="border rounded px-2 py-1"><option value="">None</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
      </div>
      <button type="submit" disabled={form.address.trim().length < 5} className="px-3 py-2 bg-teal-600 text-white rounded text-sm disabled:bg-gray-400">Add unit</button>
      {error && <p className="text-sm text-red-700">{error}</p>}
    </form>
  );
}

function Groups({ groups, onAct }: { groups: Group[]; onAct: (fn: () => Promise<string>) => Promise<void> }) {
  const [name, setName] = useState(""); const [address, setAddress] = useState("");
  return (
    <div className="border-t pt-4 space-y-2">
      <h3 className="font-medium">Location groups (admin only)</h3>
      <ul className="text-sm">
        {groups.map((g) => (
          <li key={g.id} className="flex gap-3 items-center">
            <span>{g.name} · {g.address}</span>
            {g.verifiedAt ? <span className="text-green-700">Verified</span> : (
              <button type="button" className="underline text-teal-700" onClick={() => {
                const reason = window.prompt("How was this building verified?");
                if (reason) void onAct(async () => { await send("POST", `/api/admin/portfolio/location-groups/${g.id}/verify`, { reason, requestId: crypto.randomUUID() }); return "Group verified."; });
              }}>Verify</button>
            )}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2 items-end text-sm">
        <label className="flex flex-col">Name<input value={name} onChange={(e) => setName(e.target.value)} className="border rounded px-2 py-1" /></label>
        <label className="flex flex-col">Address<input value={address} onChange={(e) => setAddress(e.target.value)} className="border rounded px-2 py-1" /></label>
        <button type="button" disabled={name.trim().length < 2 || address.trim().length < 5} className="px-3 py-2 bg-teal-600 text-white rounded disabled:bg-gray-400"
          onClick={() => void onAct(async () => { await send("POST", "/api/admin/portfolio/location-groups", { name, address, requestId: crypto.randomUUID() }); setName(""); setAddress(""); return "Group created."; })}>Create group</button>
      </div>
    </div>
  );
}

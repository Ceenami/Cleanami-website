"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";

/**
 * Phase 3B M2 Calendar Discrepancy panel (FR-A5.4, FR-A5.5; N-B4, D01.5b). One panel
 * for both audiences (scope control: "discrepancy UI is one panel"). Client-only:
 * it reads session-scoped APIs, so nothing reaches the shared [slug] SSR payload.
 */
type Candidate = { key: string; start: string; deadline: string; cleanDay: string };
type Review = {
  id: string; kind: string; state: string; reason: string; createdAt: string; requestedAt: string | null;
  resolvedAt: string | null; resolutionReason: string | null; jobId: string; jobStatus: string;
  checkInTime: string; checkOutTime: string; oldSnapshot: Record<string, unknown>; candidates: Candidate[];
  propertyId: string; unit: string; buildingLabel: string | null; pinned: boolean; customerName?: string;
};
type Terms = { late: boolean; feeCents: number | null; message: string };

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
const STATE: Record<string, string> = {
  open: "Review required", keep_requested: "Keep requested", remove_requested: "Removal requested",
  resolved_kept: "Kept", resolved_removed: "Removed", resolved_rematched: "Matched to the calendar",
};

async function send(method: string, url: string, body?: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export function CalendarReviewPanel({ scope }: { scope: "admin" | "customer" }) {
  const base = scope === "admin" ? "/api/admin/calendar/discrepancies" : "/api/customer/calendar/discrepancies";
  const key = ["calendar-reviews", scope];
  const queries = useQueryClient();
  const { data } = useQuery<{ discrepancies: Review[] }>({
    queryKey: key,
    queryFn: async () => { const r = await fetch(base, { cache: "no-store" }); if (!r.ok) throw new Error("load"); return r.json(); },
  });
  const [message, setMessage] = useState<string | null>(null);
  const list = data?.discrepancies ?? [];
  if (!list.length) return null;
  const unresolved = list.filter((d) => !d.state.startsWith("resolved"));
  const act = async (fn: () => Promise<string>) => {
    setMessage(null);
    try { setMessage(await fn()); } catch (e) { setMessage(e instanceof Error ? e.message : "Failed"); }
    await Promise.all([queries.invalidateQueries({ queryKey: key }), queries.invalidateQueries({ queryKey: ["customer-job-list"] })]);
  };

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-4 border-l-4 border-amber-500" aria-labelledby="calendar-review-heading">
      <div>
        <h2 id="calendar-review-heading" className="text-lg font-semibold text-gray-900">Calendar Discrepancy — Review Required</h2>
        <p className="text-sm text-gray-600">
          {unresolved.length
            ? `${unresolved.length} clean${unresolved.length === 1 ? "" : "s"} no longer match${unresolved.length === 1 ? "es" : ""} the booking calendar. They stay scheduled and nothing is canceled or charged until they are reviewed.`
            : "No cleans need review. Recent decisions are listed below."}
        </p>
      </div>
      {message && <p role="status" className="text-sm text-gray-800 bg-gray-50 rounded p-2">{message}</p>}
      <ul className="divide-y divide-gray-100">
        {list.map((d) => <ReviewRow key={d.id} d={d} scope={scope} base={base} act={act} />)}
      </ul>
    </section>
  );
}

function ReviewRow({ d, scope, base, act }: { d: Review; scope: "admin" | "customer"; base: string; act: (fn: () => Promise<string>) => Promise<void> }) {
  const [terms, setTerms] = useState<Terms | null>(null);
  const [reason, setReason] = useState("");
  const [choice, setChoice] = useState(d.candidates[0]?.key ?? "");
  const resolved = d.state.startsWith("resolved");
  const oldStart = typeof d.oldSnapshot.checkInTime === "string" ? d.oldSnapshot.checkInTime : d.checkInTime;
  const requestId = () => crypto.randomUUID();
  const canCustomerAct = scope === "customer" && (d.state === "open" || d.state === "keep_requested");
  const needReason = reason.trim().length < 5;

  return (
    <li className="py-3 text-sm space-y-2">
      <div className="flex flex-wrap justify-between gap-2">
        <div>
          <p className="font-medium text-gray-900">{d.unit}{d.customerName ? ` — ${d.customerName}` : ""}</p>
          <p className="text-gray-700">Scheduled clean: {when(d.checkInTime)} Eastern{oldStart !== d.checkInTime ? ` (was ${when(oldStart)})` : ""}</p>
          <p className="text-gray-600">Why: {d.reason}.</p>
          {d.candidates.length > 0 && (
            <p className="text-gray-600">In the calendar now: {d.candidates.map((c) => when(c.start)).join("; ")}</p>
          )}
          {resolved && <p className="text-gray-500">{d.resolutionReason}</p>}
        </div>
        <span className={`font-medium ${resolved ? "text-gray-500" : "text-amber-700"}`}>{STATE[d.state] ?? d.state}{d.pinned ? " · pinned" : ""}</span>
      </div>

      {canCustomerAct && (
        <div className="flex flex-wrap gap-2 items-center">
          <button type="button" className="px-3 py-2 rounded bg-teal-600 text-white" onClick={() => act(async () => {
            await send("POST", `${base}/${d.id}`, { action: "keep", requestId: requestId() });
            return "Kept: this clean stays on its original date.";
          })}>Keep this clean</button>
          {!terms ? (
            <button type="button" className="px-3 py-2 rounded border" onClick={() => act(async () => {
              setTerms(await send("GET", `${base}/${d.id}`));
              return "Review the cancellation terms below before confirming.";
            })}>Remove…</button>
          ) : (
            <span className="flex flex-wrap gap-2 items-center">
              <span className="text-gray-700">{terms.message}</span>
              <button type="button" className="px-3 py-2 rounded bg-red-600 text-white" onClick={() => act(async () => {
                await send("POST", `${base}/${d.id}`, { action: "remove", requestId: requestId() });
                return "Removal requested. CleanNami will confirm it under the cancellation policy shown.";
              })}>Ask CleanNami to remove it</button>
            </span>
          )}
        </div>
      )}

      {scope === "admin" && !resolved && (
        <div className="space-y-2">
          <label className="block text-gray-700">Reason (required for remove, re-match, reopen)
            <input className="mt-1 block w-full border rounded px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2 items-center">
            <button type="button" className="px-3 py-2 rounded bg-teal-600 text-white" onClick={() => act(async () => {
              await send("POST", `${base}/${d.id}`, { action: "keep", requestId: requestId() });
              return "Kept and pinned on its original date.";
            })}>Keep</button>
            {!terms ? (
              <button type="button" className="px-3 py-2 rounded border" onClick={() => act(async () => {
                setTerms(await send("GET", `${base}/${d.id}`));
                return "Cancellation terms loaded.";
              })}>Remove…</button>
            ) : (
              <button type="button" disabled={needReason} className="px-3 py-2 rounded bg-red-600 text-white disabled:bg-gray-300" onClick={() => act(async () => {
                await send("POST", `${base}/${d.id}`, { action: "remove", reason, requestId: requestId() });
                return "Removed through the cancellation policy; assigned and offered cleaners were told.";
              })}>Confirm removal ({d.state === "remove_requested" ? "customer request" : "admin"}: {terms.message})</button>
            )}
            {d.candidates.length > 0 && (
              <>
                <select aria-label="Booking to match" className="border rounded px-2 py-1" value={choice} onChange={(e) => setChoice(e.target.value)}>
                  {d.candidates.map((c) => <option key={c.key} value={c.key}>{when(c.start)}</option>)}
                </select>
                <button type="button" disabled={needReason || !choice} className="px-3 py-2 rounded border disabled:text-gray-400" onClick={() => act(async () => {
                  await send("POST", `${base}/${d.id}`, { action: "rematch", key: choice, reason, requestId: requestId() });
                  return "Matched: the clean moved to the chosen booking.";
                })}>Match to this booking</button>
              </>
            )}
            {(d.state === "keep_requested" || d.state === "remove_requested") && (
              <button type="button" disabled={needReason} className="px-3 py-2 rounded border disabled:text-gray-400" onClick={() => act(async () => {
                await send("POST", `${base}/${d.id}`, { action: "reopen", reason, requestId: requestId() });
                return "Request declined; the review is open again.";
              })}>Decline request</button>
            )}
            <Link className="underline text-teal-700" href={`/admin/job-oversight/${d.jobId}`}>Open job</Link>
          </div>
        </div>
      )}

      {scope === "admin" && d.state === "resolved_kept" && d.pinned && (
        <div className="flex flex-wrap gap-2 items-center">
          <input aria-label="Reason to unpin" placeholder="Reason to unpin" className="border rounded px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="button" disabled={needReason} className="px-3 py-2 rounded border disabled:text-gray-400" onClick={() => act(async () => {
            await send("POST", `/api/admin/calendar/jobs/${d.jobId}/unpin`, { reason, requestId: requestId() });
            return "Unpinned: the next calendar sync treats this clean normally.";
          })}>Unpin</button>
        </div>
      )}
    </li>
  );
}

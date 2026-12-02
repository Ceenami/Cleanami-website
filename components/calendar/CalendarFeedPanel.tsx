"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

/**
 * Phase 3B M2 unit calendar (PRD §8.4.7, §8.4.9, FR-A5.1; N-B1, N-B3, N-B5).
 * Shows the feed's source and health, and attaches or replaces it only through a
 * preview that the person confirms. Client-only: admin or the owning customer.
 */
type Status = {
  url: string | null; source: string | null; blockHandling: string | null; lastSuccessAt: string | null;
  syncError: { message: string | null; since: string | null; failures: number } | null;
  multiPlatformListing: boolean; setupStatus: string | null; canSetMultiPlatform: boolean;
};
type Preview = {
  token: string; source: string; blockHandling: string; events: number; reservations: number; blocks: number; blocksSkipped: number;
  cancelledIgnored: number; invalidEvents: number; jobsToCreate: number;
  reconciliation: { kept: number; rematched: number; ambiguous: number; missing: number; pinned: number };
  duplicateOf: string | null; warnings: string[];
};
const SOURCE: Record<string, string> = { airbnb: "Airbnb", vrbo: "Vrbo", booking: "Booking.com", channel_manager: "Channel manager", unknown: "Other calendar" };

async function send(method: string, url: string, body: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export function CalendarFeedPanel({ propertyId }: { propertyId: string }) {
  const key = ["calendar-feed", propertyId];
  const queries = useQueryClient();
  const { data } = useQuery<Status>({
    queryKey: key,
    queryFn: async () => { const r = await fetch(`/api/calendar/units/${propertyId}/feed`, { cache: "no-store" }); if (!r.ok) throw new Error("load"); return r.json(); },
  });
  const [url, setUrl] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [duplicateReason, setDuplicateReason] = useState("");
  const [mpReason, setMpReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (!data || data.setupStatus !== "active") return null;
  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMessage(null);
    try { setMessage(await fn()); } catch (e) { setMessage(e instanceof Error ? e.message : "Failed"); }
    setBusy(false);
    await Promise.all([queries.invalidateQueries({ queryKey: key }), queries.invalidateQueries({ queryKey: ["calendar-reviews"] })]);
  };
  const r = preview?.reconciliation;

  return (
    <section className="bg-white rounded-lg shadow-md p-6 space-y-4" aria-labelledby={`feed-${propertyId}`}>
      <div>
        <h2 id={`feed-${propertyId}`} className="text-lg font-semibold text-gray-900">Booking calendar</h2>
        {data.url ? (
          <p className="text-sm text-gray-700 break-all">
            {SOURCE[data.source ?? "unknown"] ?? data.source} · {data.blockHandling === "skip_identified" ? "blocked dates get no clean" : "every event gets a clean"}
            {data.lastSuccessAt ? ` · last synced ${new Date(data.lastSuccessAt).toLocaleString()}` : " · not synced yet"}
          </p>
        ) : <p className="text-sm text-gray-700">No calendar attached.</p>}
        {data.syncError && (
          <p role="alert" className="mt-2 text-sm text-red-700">
            Sync Error ({data.syncError.failures} failed attempt{data.syncError.failures === 1 ? "" : "s"}): {data.syncError.message}. Scheduled cleans are kept; nothing is canceled until the calendar syncs again.
          </p>
        )}
      </div>

      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); run(async () => {
        setPreview(await send("POST", `/api/calendar/units/${propertyId}/feed/preview`, { url }));
        return "Check what this calendar will do, then confirm.";
      }); }}>
        <label className="block text-sm text-gray-700">{data.url ? "Replace calendar" : "Attach calendar"} (https:// or webcal:// link)
          <input type="url" required className="mt-1 block w-full border rounded px-2 py-1" value={url}
            onChange={(e) => { setUrl(e.target.value); setPreview(null); }} placeholder="https://…" />
        </label>
        <button type="submit" disabled={busy || !url} className="px-3 py-2 rounded border disabled:text-gray-400">Check calendar</button>
      </form>

      {preview && r && (
        <div className="rounded bg-gray-50 p-3 text-sm space-y-1">
          <p>{SOURCE[preview.source] ?? preview.source}: {preview.events} events — {preview.reservations} bookings, {preview.blocks} blocked periods ({preview.blocksSkipped} skipped), {preview.cancelledIgnored} cancelled ignored{preview.invalidEvents ? `, ${preview.invalidEvents} unreadable` : ""}.</p>
          <p>New cleans to create: {preview.jobsToCreate}.</p>
          {data.url && <p>Upcoming cleans: {r.kept} same booking, {r.rematched} matched by dates, {r.ambiguous} need a choice, {r.missing} not found{r.pinned ? `, ${r.pinned} pinned (unchanged)` : ""}. Cleans that need a choice or are not found go to review; none are canceled or charged.</p>}
          {preview.warnings.map((w) => <p key={w} className="text-amber-700">{w}</p>)}
          {preview.duplicateOf && <p className="text-red-700">This link is already used by {preview.duplicateOf}.</p>}
          {preview.duplicateOf && data.canSetMultiPlatform && (
            <label className="block">Reason to use it here as well
              <input className="mt-1 block w-full border rounded px-2 py-1" value={duplicateReason} onChange={(e) => setDuplicateReason(e.target.value)} />
            </label>
          )}
          <button type="button" disabled={busy || (!!preview.duplicateOf && (!data.canSetMultiPlatform || duplicateReason.trim().length < 5))}
            className="mt-2 px-3 py-2 rounded bg-teal-600 text-white disabled:bg-gray-300" onClick={() => run(async () => {
              const result = await send("POST", `/api/calendar/units/${propertyId}/feed`, {
                url, token: preview.token, requestId: crypto.randomUUID(), ...(preview.duplicateOf ? { duplicateReason } : {}),
              });
              setPreview(null); setUrl("");
              return `Calendar saved. ${result.message ?? ""}`;
            })}>Confirm {data.url ? "replacement" : "calendar"}</button>
        </div>
      )}

      {data.canSetMultiPlatform && data.url && (
        <div className="border-t pt-3 space-y-2 text-sm">
          <p className="text-gray-700">Listed on more than one platform: <strong>{data.multiPlatformListing ? "yes" : "no"}</strong>. When yes, every calendar event gets a clean, because other platforms&apos; bookings show here as blocked dates.</p>
          <div className="flex flex-wrap gap-2">
            <input aria-label="Reason" placeholder="Reason" className="border rounded px-2 py-1" value={mpReason} onChange={(e) => setMpReason(e.target.value)} />
            <button type="button" disabled={busy || mpReason.trim().length < 5} className="px-3 py-2 rounded border disabled:text-gray-400" onClick={() => run(async () => {
              await send("POST", `/api/admin/calendar/units/${propertyId}/multi-platform`, { enabled: !data.multiPlatformListing, reason: mpReason, requestId: crypto.randomUUID() });
              setMpReason("");
              return "Saved. It applies from the next calendar sync.";
            })}>{data.multiPlatformListing ? "Mark single-platform" : "Mark multi-platform"}</button>
          </div>
        </div>
      )}
      {message && <p role="status" className="text-sm text-gray-800">{message}</p>}
    </section>
  );
}

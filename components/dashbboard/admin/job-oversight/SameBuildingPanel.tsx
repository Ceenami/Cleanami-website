"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

/**
 * Phase 3B M4 same-building dispatch switch (PRD FR-A7.7). Client-only and admin-guarded by its API,
 * so nothing reaches the shared [slug] SSR payload. Only a Super Admin can change it.
 */
type State =
  | { available: false }
  | {
      available: true;
      globalOn: boolean;
      groups: Array<{ id: string; name: string; address: string; verified: boolean; dispatchEnabled: boolean }>;
      plannedDays: Array<{ cleanerId: string; cleanerName: string; day: string; jobs: number; firstStart: string; lastEnd: string }>;
      audit: Array<{ scope: string; groupName: string | null; enabled: boolean; actor: string; reason: string; createdAt: string }>;
    };

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

export function SameBuildingPanel({ isSuperAdmin }: { isSuperAdmin: boolean }) {
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { data } = useQuery<State>({
    queryKey: ["admin-same-building"],
    queryFn: async () => {
      const r = await fetch("/api/admin/same-building", { cache: "no-store" });
      if (!r.ok) throw new Error("load");
      return r.json();
    },
  });
  if (!data?.available) return null;

  const change = async (scope: "global" | "location_group", groupId: string | null, enabled: boolean, label: string) => {
    const reason = window.prompt(`${enabled ? "Turn on" : "Turn off"} same-building dispatch for ${label}. Reason (required):`);
    if (!reason || reason.trim().length < 5) return;
    setBusy(true);
    try {
      const res = await fetch("/api/admin/same-building", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, groupId, enabled, reason }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Not saved");
      queries.setQueryData(["admin-same-building"], body);
      toast.success(
        enabled
          ? "Turned on"
          : "Turned off. Nobody was unassigned; days already planned are listed below. A later time change on one of them follows the one-job rule and may release the moved job.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Not saved");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-lg border bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">Same-building dispatch</h2>
          <p className="text-sm text-gray-600">
            One cleaner may take several units on one day only inside one building, at least 10 minutes apart and
            within 9 hours. Everything else keeps the one-job-per-day rule.
          </p>
          <ul className="mt-1 list-disc pl-5 text-sm text-gray-600">
            <li>
              <span className="font-medium">Global</span> is the master on/off for the whole site. Off: every cleaner
              keeps one job per day, whatever the buildings below say.
            </li>
            <li>
              <span className="font-medium">Dispatch</span> picks which buildings take part. Only a verified building
              can be turned on.
            </li>
            <li>Multi-unit days need both: Global on and that building&apos;s Dispatch on.</li>
            <li>Turning either off unassigns nobody; it applies to new assignments.</li>
          </ul>
        </div>
        <button
          type="button"
          disabled={!isSuperAdmin || busy}
          onClick={() => void change("global", null, !data.globalOn, "all buildings (global switch)")}
          className="rounded border px-3 py-1 text-sm disabled:opacity-50"
        >
          Global: {data.globalOn ? "On" : "Off"}
        </button>
      </div>
      {!data.globalOn && data.groups.some((g) => g.dispatchEnabled) && (
        <p className="rounded bg-amber-50 p-2 text-sm text-amber-900">
          Global is off, so the buildings turned on below have no effect yet. Turn Global on when you are ready.
        </p>
      )}
      {data.globalOn && !data.groups.some((g) => g.dispatchEnabled) && (
        <p className="rounded bg-amber-50 p-2 text-sm text-amber-900">
          Global is on, but no building is turned on, so every cleaner still has one job per day.
        </p>
      )}
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-gray-500">
            <th className="py-1">Building</th>
            <th>Address</th>
            <th>Verified</th>
            <th>Dispatch</th>
          </tr>
        </thead>
        <tbody>
          {data.groups.map((g) => (
            <tr key={g.id} className="border-t">
              <td className="py-1">{g.name}</td>
              <td>{g.address}</td>
              <td>{g.verified ? "Yes" : "No"}</td>
              <td>
                <button
                  type="button"
                  disabled={!isSuperAdmin || busy || (!g.verified && !g.dispatchEnabled)}
                  onClick={() => void change("location_group", g.id, !g.dispatchEnabled, g.name)}
                  className="rounded border px-2 py-0.5 disabled:opacity-50"
                >
                  {g.dispatchEnabled ? "On" : "Off"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!isSuperAdmin && <p className="text-xs text-gray-500">Only a Super Admin can change these switches.</p>}
      <div>
        <h3 className="text-sm font-medium">Planned multi-unit days</h3>
        {data.plannedDays.length === 0 ? (
          <p className="text-sm text-gray-500">None.</p>
        ) : (
          <ul className="text-sm">
            {data.plannedDays.map((d) => (
              <li key={`${d.cleanerId}:${d.day}`}>
                {d.day}: {d.cleanerName || d.cleanerId}, {d.jobs} units, {time(d.firstStart)} to {time(d.lastEnd)} Eastern
              </li>
            ))}
          </ul>
        )}
      </div>
      {data.audit.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer">Change history</summary>
          <ul>
            {data.audit.map((a, i) => (
              <li key={i}>
                {when(a.createdAt)}: {a.scope === "global" ? "Global" : a.groupName} turned {a.enabled ? "on" : "off"} by{" "}
                {a.actor}: {a.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

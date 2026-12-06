"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { CALENDAR_STATUS_LABELS, type CalendarStatusGroup } from "@/lib/jobs/calendar-status";

/**
 * Phase 3B M5 customer portfolio calendar (PRD FR-A6.3; client N-B6, D01.4a). Client-only:
 * reads /api/customer/jobs/calendar, which is scoped to the signed-in customer, so nothing
 * from this view is in the shared [slug] SSR payload (FR-A6.4). Eastern time throughout.
 */
type Job = { id: string; day: string | null; arrival: string | null; status: CalendarStatusGroup; review: boolean; unitId: string;
  unitName: string; address: string; serviceLabel: string; href: string };
type Data = { jobs: Job[]; blocks: { unitId: string; unitName: string; from: string; until: string }[];
  syncErrors: { unitId: string; unitName: string; since: string | null }[];
  filters: { units: { id: string; name: string; buildingLabel: string | null }[]; buildings: string[] } };

const TZ = "America/New_York";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STYLE: Record<CalendarStatusGroup, string> = {
  scheduled: "border-gray-400 bg-gray-50 text-gray-900",
  assigned: "border-teal-600 bg-teal-50 text-teal-900",
  in_progress: "border-blue-600 bg-blue-50 text-blue-900",
  completed: "border-green-700 bg-green-50 text-green-900",
  canceled: "border-gray-300 bg-white text-gray-500 line-through",
};
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const pad = (n: number) => String(n).padStart(2, "0");
function monthDays(month: string) {
  const [y, m] = month.split("-").map(Number);
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { first: `${month}-01`, last: `${month}-${pad(count)}`, count, lead: new Date(Date.UTC(y, m - 1, 1)).getUTCDay() };
}
function shiftMonth(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
const monthLabel = (month: string) => new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const dayLabel = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ }) : "");
/** All-day block ends are exclusive (the first free day); a same-day range covers that day. */
const blocked = (b: { from: string; until: string }, day: string) => (b.until > b.from ? day >= b.from && day < b.until : day === b.from);

function JobChip({ job, compact }: { job: Job; compact?: boolean }) {
  return (
    <Link href={job.href} className={`block border-l-4 rounded px-1.5 py-0.5 text-xs hover:underline focus-visible:outline-2 focus-visible:outline-teal-700 ${STYLE[job.status]}`}>
      <span className="font-medium [overflow-wrap:anywhere]">{job.unitName}</span>
      {!compact && <span className="block">{time(job.arrival)} · {job.serviceLabel}</span>}
      <span className="block">{CALENDAR_STATUS_LABELS[job.status]}{job.review && <strong className="ml-1 text-amber-800 no-underline">· Needs review</strong>}</span>
    </Link>
  );
}

export function CustomerPortfolioCalendar() {
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [layout, setLayout] = useState<"month" | "list">("month");
  const [unit, setUnit] = useState(""); const [building, setBuilding] = useState(""); const [status, setStatus] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const { first, last, count, lead } = monthDays(month);
  const params = new URLSearchParams({ from: first, to: last, ...(unit ? { unit } : {}), ...(building ? { building } : {}), ...(status ? { status } : {}) });
  const { data, isPending, isError } = useQuery<Data>({
    queryKey: ["customer-portfolio-calendar", params.toString()],
    queryFn: async () => {
      const r = await fetch(`/api/customer/jobs/calendar?${params}`, { cache: "no-store" });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? "Could not load your calendar.");
      return r.json();
    },
  });
  const byDay = useMemo(() => {
    const map = new Map<string, Job[]>();
    for (const j of data?.jobs ?? []) if (j.day) map.set(j.day, [...(map.get(j.day) ?? []), j]);
    return map;
  }, [data]);
  const days = Array.from({ length: count }, (_, i) => `${month}-${pad(i + 1)}`);
  const cells: (string | null)[] = [...Array(lead).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  const blocksOn = (day: string) => (data?.blocks ?? []).filter((b) => blocked(b, day));
  const units = data?.filters.units ?? [];
  const now = today();

  return (
    <section aria-labelledby="portfolio-calendar-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="portfolio-calendar-heading" className="text-xl font-semibold">Calendar</h2>
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Previous month" onClick={() => { setSelected(null); setMonth(shiftMonth(month, -1)); }} className="min-h-11 min-w-11 rounded hover:bg-gray-100">‹</button>
          <p aria-live="polite" className="min-w-36 text-center font-medium">{monthLabel(month)}</p>
          <button type="button" aria-label="Next month" onClick={() => { setSelected(null); setMonth(shiftMonth(month, 1)); }} className="min-h-11 min-w-11 rounded hover:bg-gray-100">›</button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col">Unit
          <select value={unit} onChange={(e) => setUnit(e.target.value)} className="border rounded px-2 py-1 min-h-9">
            <option value="">All units</option>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
        {(data?.filters.buildings.length ?? 0) > 0 && (
          <label className="flex flex-col">Building
            <select value={building} onChange={(e) => setBuilding(e.target.value)} className="border rounded px-2 py-1 min-h-9">
              <option value="">All buildings</option>{data!.filters.buildings.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
        )}
        <label className="flex flex-col">Status
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="border rounded px-2 py-1 min-h-9">
            <option value="">All statuses</option>{Object.entries(CALENDAR_STATUS_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <div role="group" aria-label="Calendar layout" className="inline-flex rounded bg-gray-100 p-1">
          {(["month", "list"] as const).map((v) => (
            <button key={v} type="button" aria-pressed={layout === v} onClick={() => setLayout(v)} className={`px-3 min-h-9 rounded ${layout === v ? "bg-white shadow-sm text-teal-800" : "text-gray-600"}`}>{v === "month" ? "Month" : "List"}</button>
          ))}
        </div>
      </div>

      <ul aria-label="Legend" className="flex flex-wrap gap-2 text-xs">
        {(Object.keys(STYLE) as CalendarStatusGroup[]).map((s) => <li key={s} className={`border-l-4 rounded px-1.5 ${STYLE[s]}`}>{CALENDAR_STATUS_LABELS[s]}</li>)}
        <li className="rounded px-1.5 bg-[repeating-linear-gradient(45deg,#f3f4f6,#f3f4f6_4px,#e5e7eb_4px,#e5e7eb_8px)]">Owner block (no clean)</li>
        <li className="rounded px-1.5 text-amber-800 font-semibold">Needs review</li>
      </ul>

      {(data?.syncErrors.length ?? 0) > 0 && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          <p className="font-medium">Sync Error: we could not read the booking calendar for {data!.syncErrors.map((e) => e.unitName).join(", ")}.</p>
          <p>Existing cleans are kept. New or changed bookings for {data!.syncErrors.length === 1 ? "this unit" : "these units"} will not appear until the calendar link works again.</p>
        </div>
      )}

      {isPending ? <p role="status">Loading your calendar…</p> : isError ? <p role="alert">Could not load your calendar. Refresh to try again.</p> : layout === "list" ? (
        <div className="space-y-4">
          {days.filter((d) => byDay.has(d) || blocksOn(d).length).length === 0 && <p className="text-sm text-gray-600">Nothing scheduled in {monthLabel(month)}.</p>}
          {days.filter((d) => byDay.has(d) || blocksOn(d).length).map((d) => (
            <section key={d} aria-labelledby={`cal-${d}`}>
              <h3 id={`cal-${d}`} className="text-sm font-semibold"><time dateTime={d}>{dayLabel(d)}</time></h3>
              <div className="mt-1 space-y-1">
                {(byDay.get(d) ?? []).map((j) => <JobChip key={j.id} job={j} />)}
                {blocksOn(d).map((b) => <p key={b.unitId + b.from} className="text-xs text-gray-700">{b.unitName}: owner block (no clean)</p>)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          <table className="w-full table-fixed border-collapse" aria-label={monthLabel(month)}>
            <thead><tr>{WEEKDAYS.map((w) => <th key={w} scope="col" className="pb-1 text-xs font-medium text-gray-500">{w}</th>)}</tr></thead>
            <tbody>
              {Array.from({ length: cells.length / 7 }, (_, w) => (
                <tr key={w}>{cells.slice(w * 7, w * 7 + 7).map((d, i) => {
                  if (!d) return <td key={`x${i}`} aria-hidden="true" className="border bg-gray-50" />;
                  const list = byDay.get(d) ?? [], blocks = blocksOn(d);
                  return (
                    <td key={d} className={`border align-top p-1 h-24 ${blocks.length ? "bg-[repeating-linear-gradient(45deg,#f9fafb,#f9fafb_4px,#f3f4f6_4px,#f3f4f6_8px)]" : ""}`}>
                      <button type="button" onClick={() => setSelected(d)} aria-label={`${dayLabel(d)}: ${list.length} clean${list.length === 1 ? "" : "s"}${blocks.length ? `, ${blocks.length} owner block${blocks.length === 1 ? "" : "s"}` : ""}`}
                        aria-current={d === now ? "date" : undefined}
                        className={`text-xs font-semibold rounded-full size-6 ${d === now ? "bg-teal-700 text-white" : ""} ${selected === d ? "ring-2 ring-teal-700" : ""}`}>{Number(d.slice(8))}</button>
                      <div className="mt-1 space-y-0.5 hidden md:block">
                        {list.slice(0, 2).map((j) => <JobChip key={j.id} job={j} compact />)}
                        {list.length > 2 && <button type="button" onClick={() => setSelected(d)} className="text-xs text-teal-800 underline">+{list.length - 2} more</button>}
                      </div>
                      {list.length > 0 && <p className="md:hidden text-[10px] text-teal-800 font-semibold">{list.length}</p>}
                    </td>
                  );
                })}</tr>
              ))}
            </tbody>
          </table>
          {selected && (
            <section aria-labelledby="cal-selected" className="border-t pt-3">
              <div className="flex items-center justify-between"><h3 id="cal-selected" className="text-sm font-semibold">{dayLabel(selected)}</h3>
                <button type="button" onClick={() => setSelected(null)} className="text-sm text-teal-800 min-h-9">Close</button></div>
              <div className="mt-1 space-y-1">
                {(byDay.get(selected) ?? []).map((j) => <JobChip key={j.id} job={j} />)}
                {blocksOn(selected).map((b) => <p key={b.unitId + b.from} className="text-xs text-gray-700">{b.unitName}: owner block (no clean)</p>)}
                {!byDay.get(selected) && !blocksOn(selected).length && <p className="text-sm text-gray-600">Nothing scheduled.</p>}
              </div>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

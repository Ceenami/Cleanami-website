"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader } from "lucide-react";
import type { CleanerDayView as Day } from "@/lib/queries/cleaner-day";
import { CleanerPageMessage } from "@/components/cleaner/CleanerPageMessage";

/** PRD FR-A8.1 day view: one Eastern day, grouped by building, in planned order. */
const time = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) : "—";
const money = (n: number) => `$${n.toFixed(2)}`;
const LAUNDRY: Record<string, string> = { in_unit: "In-unit laundry", off_site: "Off-site laundry" };

export function CleanerDayView({ date }: { date: string }) {
  const [day, setDay] = useState<Day | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/cleaner/jobs/day?date=${encodeURIComponent(date)}`, { cache: "no-store" });
        const body = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) setError(body.error ?? "Could not load the day.");
        else setDay(body as Day);
      } catch {
        if (live) setError("Could not load the day.");
      }
    })();
    return () => {
      live = false;
    };
  }, [date]);

  if (error) return <CleanerPageMessage title="Day unavailable" message={error} variant="warning" />;
  if (!day)
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <Loader className="h-8 w-8 animate-spin text-brand" />
      </div>
    );

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h3 className="font-semibold">
          {new Date(`${day.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })}
        </h3>
        <Link href="/cleaner/jobs" className="text-sm text-brand underline">
          All jobs
        </Link>
      </div>
      {day.buildings.length === 0 && <p className="text-sm text-gray-500">No working jobs on this day.</p>}
      {day.buildings.map((building) => (
        <section key={building.label} className="rounded-lg border bg-white p-3 space-y-3">
          <h4 className="font-medium">{building.label}</h4>
          <ol className="space-y-3">
            {building.units.map((unit) => (
              <li key={unit.jobId} className="border-t pt-2 text-sm space-y-1">
                <div className="flex justify-between gap-2">
                  <span className="font-medium">
                    {unit.sequence}. {unit.unitLabel ?? unit.address ?? "Unit"}
                  </span>
                  <span>{money(unit.pay)}{unit.payout ? ` (payout ${unit.payout.status ?? "recorded"})` : ""}</span>
                </div>
                <div>
                  {unit.plannedStart
                    ? `Planned ${time(unit.plannedStart)} – ${time(unit.plannedEnd)}`
                    : `Start from ${time(unit.readyAt)}`}
                  {" · "}Finish by {time(unit.deadline)} · About {Math.round(unit.expectedMinutes / 6) / 10} h
                </div>
                <div className="text-gray-600">
                  {[
                    unit.tasks.laundry ? `${LAUNDRY[unit.tasks.laundry] ?? "Laundry"}${unit.tasks.laundryLoads ? ` (${unit.tasks.laundryLoads} loads)` : ""}` : null,
                    unit.tasks.hotTub ? "Hot tub" : null,
                    unit.tasks.drainDue ? "Drain due" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "Standard turnover"}
                </div>
                {(unit.access.entryMethod || unit.access.entryInstructions || unit.access.parking) && (
                  <details>
                    <summary className="cursor-pointer text-brand">Access for this unit</summary>
                    {unit.access.entryMethod && <p>Entry: {unit.access.entryMethod}</p>}
                    {unit.access.entryInstructions && <p className="whitespace-pre-wrap">{unit.access.entryInstructions}</p>}
                    {unit.access.parking && <p>Parking: {unit.access.parking}</p>}
                  </details>
                )}
                {unit.customerNotes && <p className="whitespace-pre-wrap text-gray-600">Notes: {unit.customerNotes}</p>}
                <Link href={`/cleaner/jobs/${unit.jobId}`} className="text-brand underline">
                  Open job (check-in, checklist, photos)
                </Link>
              </li>
            ))}
          </ol>
        </section>
      ))}
      {day.buildings.length > 0 && (
        <div className="rounded-lg border bg-gray-50 p-3 text-sm">
          <div className="flex justify-between font-medium">
            <span>Day total{day.total.estimated ? " (estimated until completed)" : ""}</span>
            <span>{money(day.total.amount)}</span>
          </div>
          <p className="text-gray-500">Each job is paid separately.</p>
        </div>
      )}
    </div>
  );
}

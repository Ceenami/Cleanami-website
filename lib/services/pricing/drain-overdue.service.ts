import "server-only";
import { db } from "@/db";
import { sql } from "drizzle-orm";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { cadenceDays, drainOverdueSince } from "@/lib/pricing/drain-cadence";
import { DRAIN_HAPPENS_SQL } from "@/lib/pricing/drain-jobs";
import { toEasternDateString } from "@/lib/time/eastern";

type Row = Record<string, unknown>;
const list = (r: unknown) => (Array.isArray(r) ? r : (r as { rows?: unknown[] }).rows ?? []) as Row[];

/**
 * 3B M3 FR-A10.4: a unit that sells a periodic drain and has no drain completed
 * or scheduled by anchor + cadence + 14 days is flagged (`drain_overdue_since`,
 * 0082) and the admins get ONE alert on the transition. A drain scheduled after
 * the deadline does not clear it (the drain is still owed); the flag clears when a
 * drain completes (0082's completion trigger clears it in the same transaction, and
 * this check clears a stale flag once the anchor has moved).
 * Sequential queries only (production pooler).
 */
export async function checkOverdueDrains(today = toEasternDateString(new Date())) {
  const units = list(await db.execute(sql`select p.id, p.address, p.has_hot_tub, p.hot_tub_service, p.needs_drain,
      p.hot_tub_drain_cadence, to_char(p.last_drain_completed_at, 'YYYY-MM-DD') last_drain,
      to_char(p.drain_overdue_since, 'YYYY-MM-DD') overdue_since, s.start_date::text start_day
    from properties p join subscriptions s on s.property_id = p.id and s.status = 'active'
    where p.has_hot_tub and p.hot_tub_service and p.needs_drain and p.hot_tub_drain_cadence is not null`));
  let flagged = 0;
  let cleared = 0;
  for (const u of units) {
    const cadence = String(u.hot_tub_drain_cadence);
    if (!cadenceDays(cadence)) continue;
    const live = list(await db.execute(sql`select to_char(check_in_time at time zone 'America/New_York', 'YYYY-MM-DD') as day
      from jobs where property_id = ${String(u.id)}::uuid and addons_snapshot->>'hotTubServiceLevel' = 'deep_clean'
        and check_in_time is not null and ${DRAIN_HAPPENS_SQL}`)).map((r) => String(r.day));
    const since = drainOverdueSince({ hasHotTub: true, hotTubDrain: true, cadence,
      lastCompletedDrain: (u.last_drain as string | null) ?? null, subscriptionStart: String(u.start_day).slice(0, 10) }, today, live);
    if (since && !u.overdue_since) {
      const set = list(await db.execute(sql`update properties set drain_overdue_since = ${since}::date
        where id = ${String(u.id)}::uuid and drain_overdue_since is null returning id`));
      if (!set.length) continue;
      flagged++;
      await notifyAdmins({ type: "assignment", email: true, url: "/admin/properties",
        eventIdentity: `drain-overdue:${String(u.id)}:${since}`,
        title: "Hot-tub drain overdue",
        message: `${String(u.address)}: no hot-tub drain has been completed or scheduled since ${since}. Schedule a drain clean for this unit.` });
    } else if (!since && u.overdue_since) {
      await db.execute(sql`update properties set drain_overdue_since = null where id = ${String(u.id)}::uuid`);
      cleared++;
    }
  }
  return { checked: units.length, flagged, cleared };
}

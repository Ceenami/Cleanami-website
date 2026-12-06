import "server-only";
import { db } from "@/db";
import { calendarFeedEvents, calendarFeeds, jobs, properties } from "@/db/schemas";
import { and, asc, eq, gt, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { fromZonedTime } from "date-fns-tz";
import { getJobDisplay } from "@/lib/constants/service-type";
import { toEasternDateString } from "@/lib/time/eastern";
import { CALENDAR_STATUS_GROUPS, calendarStatusGroup, nextDay, type CalendarStatusGroup } from "@/lib/jobs/calendar-status";

/**
 * Phase 3B M5 customer portfolio calendar (PRD §8.6 FR-A6.1, FR-A6.3; client D01.4a, N-B6).
 * Every read is scoped by `customerId`, which the route takes only from the session
 * (getCustomerAuth). A unit or building of another customer simply matches nothing.
 * Customer-safe fields only: no pay, prices, access details, cleaner identities or
 * calendar text. Queries run one after another (production pooler).
 */
const TZ = "America/New_York";
const UNRESOLVED = sql.raw(`('open','keep_requested','remove_requested')`);

export type PortfolioCalendarFilters = { customerId: string; from: string; to: string; unitId?: string; building?: string; status?: CalendarStatusGroup };

const unitName = (u: { buildingLabel: string | null; unitLabel: string | null; address: string }) =>
  [u.buildingLabel, u.unitLabel].filter(Boolean).join(" · ") || u.address;

export async function customerPortfolioCalendar(f: PortfolioCalendarFilters) {
  const start = fromZonedTime(`${f.from}T00:00:00`, TZ), end = fromZonedTime(`${nextDay(f.to)}T00:00:00`, TZ);
  const units = await db.select({ id: properties.id, address: properties.address, buildingLabel: properties.buildingLabel,
    unitLabel: properties.unitLabel, setupStatus: properties.setupStatus, multiPlatformListing: properties.multiPlatformListing })
    .from(properties).where(eq(properties.customerId, f.customerId)).orderBy(asc(properties.buildingLabel), asc(properties.unitLabel), asc(properties.address));
  const building = f.building?.trim().toLowerCase();
  const inScope = units.filter((u) => (!f.unitId || u.id === f.unitId) && (!building || (u.buildingLabel ?? "").trim().toLowerCase() === building));
  const filters = {
    units: units.filter((u) => u.setupStatus !== "archived").map((u) => ({ id: u.id, name: unitName(u), buildingLabel: u.buildingLabel })),
    buildings: [...new Set(units.map((u) => u.buildingLabel?.trim()).filter(Boolean) as string[])].sort(),
  };
  if (!inScope.length) return { from: f.from, to: f.to, jobs: [], blocks: [], syncErrors: [], filters };
  const ids = inScope.map((u) => u.id);
  const byId = new Map(inScope.map((u) => [u.id, u]));

  const where: SQL[] = [inArray(jobs.propertyId, ids), gte(jobs.checkInTime, start), lt(jobs.checkInTime, end)];
  if (f.status) where.push(inArray(jobs.status, [...CALENDAR_STATUS_GROUPS[f.status]]));
  const rows = await db.select({
    id: jobs.id, status: jobs.status, checkInTime: jobs.checkInTime, propertyId: jobs.propertyId,
    serviceType: jobs.serviceType, jobLabel: jobs.jobLabel,
    // Only the two keys the service label reads; the full snapshot holds pricing and is large.
    addonsSnapshot: sql<{ cleaningLevel?: unknown; residentialPricing?: { input?: { purpose?: unknown } } } | null>`case when jobs.addons_snapshot is null then null
      else jsonb_build_object('cleaningLevel', jobs.addons_snapshot->'cleaningLevel',
        'residentialPricing', jsonb_build_object('input', jsonb_build_object('purpose', jobs.addons_snapshot#>'{residentialPricing,input,purpose}'))) end`,
    // `jobs.id` is written out: with one table in FROM, Drizzle renders a column reference
    // unqualified ("id"), which inside this sub-select would mean d.id.
    review: sql<boolean>`exists (select 1 from calendar_discrepancies d where d.job_id = jobs.id and d.state in ${UNRESOLVED})`,
  }).from(jobs).where(and(...where)).orderBy(asc(jobs.checkInTime));

  const out = rows.map((j) => {
    const u = byId.get(j.propertyId!)!;
    return {
      id: j.id, day: j.checkInTime ? toEasternDateString(j.checkInTime) : null, arrival: j.checkInTime?.toISOString() ?? null,
      status: calendarStatusGroup(j.status), review: !!j.review, unitId: u.id, unitName: unitName(u), address: u.address,
      serviceLabel: getJobDisplay(j as Parameters<typeof getJobDisplay>[0]).label, href: `/customer/job-oversight/${j.id}`,
    };
  });

  // Owner blocks are shown only where they create no clean (identified source, not multi-platform; B-D9).
  // One statement: each active feed with its block events in range.
  const feedRows = await db.select({ id: calendarFeeds.id, propertyId: calendarFeeds.propertyId, blockHandling: calendarFeeds.blockHandling,
    consecutiveFailures: calendarFeeds.consecutiveFailures, failingSince: calendarFeeds.failingSince,
    startAt: calendarFeedEvents.startAt, endAt: calendarFeedEvents.endAt, startDay: calendarFeedEvents.startDay, endDay: calendarFeedEvents.endDay })
    .from(calendarFeeds)
    .leftJoin(calendarFeedEvents, and(eq(calendarFeedEvents.feedId, calendarFeeds.id), eq(calendarFeedEvents.classification, "block"),
      lt(calendarFeedEvents.startAt, end), gt(calendarFeedEvents.endAt, start)))
    .where(and(inArray(calendarFeeds.propertyId, ids), eq(calendarFeeds.state, "active")))
    .orderBy(asc(calendarFeedEvents.startAt));
  const feeds = [...new Map(feedRows.map((x) => [x.id, x])).values()];
  const blocks = f.status ? [] : feedRows
    .filter((e) => e.startAt && e.endAt && e.blockHandling === "skip_identified" && !byId.get(e.propertyId)?.multiPlatformListing)
    .map((e) => {
      const u = byId.get(e.propertyId)!;
      // All-day events end on the day after the last blocked night (RFC 5545 DTEND is exclusive).
      const from = e.startDay ?? toEasternDateString(e.startAt!), until = e.endDay ?? toEasternDateString(e.endAt!);
      return { unitId: u.id, unitName: unitName(u), from, until };
    });
  const syncErrors = feeds.filter((x) => x.consecutiveFailures > 0).map((x) => {
    const u = byId.get(x.propertyId)!;
    return { unitId: u.id, unitName: unitName(u), since: x.failingSince?.toISOString() ?? null };
  });
  return { from: f.from, to: f.to, jobs: out, blocks, syncErrors, filters };
}

export type CustomerPortfolioCalendar = Awaited<ReturnType<typeof customerPortfolioCalendar>>;

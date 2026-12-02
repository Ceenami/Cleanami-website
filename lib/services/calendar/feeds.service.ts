import "server-only";
import { db } from "@/db";
import { calendarFeedEvents, calendarFeeds, properties, type CalendarFeed } from "@/db/schemas";
import { and, eq, ne, sql } from "drizzle-orm";
import { fromRow, toRow, type CalEvent } from "@/lib/calendar/events";
import { failureNeedsAlert } from "@/lib/calendar/health";
import { defaultBlockHandling, type FeedSource } from "@/lib/calendar/source-rules";
import { normalizeCalendarUrl } from "@/lib/calendar/url";
import { notifyAdmins } from "@/lib/queries/admin-notifications";
import { lockRequest, priorRequest, writeAdminAudit } from "@/lib/services/portfolio/audit";
import { CalendarError, unitName } from "./shared";

/**
 * Phase 3B M2 (PRD §7 0078, §8.4.7). Feed records and their latest snapshot. Every
 * write to calendar_feeds goes through this module; properties.ical_url is kept as
 * the mirror of the active feed's URL for existing readers.
 */
type Writer = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
const SNAPSHOT_CHUNK = 500;

export async function activeFeed(propertyId: string, writer: Writer = db): Promise<CalendarFeed | null> {
  const [feed] = await writer.select().from(calendarFeeds)
    .where(and(eq(calendarFeeds.propertyId, propertyId), eq(calendarFeeds.state, "active")));
  return feed ?? null;
}

export async function insertFeed(writer: Writer, input: { propertyId: string; url: string; source: FeedSource; actor: string }) {
  const [feed] = await writer.insert(calendarFeeds).values({
    propertyId: input.propertyId, url: input.url.trim(), normalizedUrl: normalizeCalendarUrl(input.url),
    source: input.source, blockHandling: defaultBlockHandling(input.source), createdBy: input.actor,
  }).returning();
  return feed;
}

/** Ends a feed. A replacement inserts the new active feed in the same transaction. */
export async function retireFeed(writer: Writer, feedId: string, actor: string) {
  await writer.update(calendarFeeds).set({ state: "replaced", replacedAt: new Date(), replacedBy: actor })
    .where(and(eq(calendarFeeds.id, feedId), eq(calendarFeeds.state, "active")));
}

export async function loadSnapshot(feedId: string, writer: Writer = db): Promise<CalEvent[]> {
  const list = await writer.select().from(calendarFeedEvents).where(eq(calendarFeedEvents.feedId, feedId));
  return list.map((r) => fromRow({ ...r, startDay: r.startDay, endDay: r.endDay }));
}

/**
 * A healthy run replaces the snapshot and clears the failure streak. A feed backfilled
 * as `unknown` takes the detected source once (create-all until then: today's behaviour).
 */
export async function recordFeedSuccess(feed: CalendarFeed, events: CalEvent[], detected: FeedSource, now: Date) {
  await db.transaction(async (tx) => {
    await tx.delete(calendarFeedEvents).where(eq(calendarFeedEvents.feedId, feed.id));
    const rowsToInsert = events.map((e) => {
      const r = toRow(e);
      return { feedId: feed.id, ...r, seenAt: now };
    });
    for (let i = 0; i < rowsToInsert.length; i += SNAPSHOT_CHUNK)
      await tx.insert(calendarFeedEvents).values(rowsToInsert.slice(i, i + SNAPSHOT_CHUNK));
    const sourceUpdate = feed.source === "unknown" && detected !== "unknown"
      ? { source: detected, blockHandling: defaultBlockHandling(detected) } : {};
    await tx.update(calendarFeeds).set({
      ...sourceUpdate, lastSuccessAt: now, lastError: null, lastErrorAt: null,
      consecutiveFailures: 0, failingSince: null, failureAlertedAt: null,
    }).where(eq(calendarFeeds.id, feed.id));
  });
}

/** Sync Error bookkeeping; one admin alert per failure streak (3 runs or 6 hours). */
export async function recordFeedFailure(feed: CalendarFeed, error: string, now: Date) {
  const [updated] = await db.update(calendarFeeds).set({
    lastError: error.slice(0, 500), lastErrorAt: now,
    consecutiveFailures: sql`${calendarFeeds.consecutiveFailures} + 1`,
    failingSince: sql`coalesce(${calendarFeeds.failingSince}, ${now.toISOString()}::timestamptz)`,
  }).where(eq(calendarFeeds.id, feed.id)).returning();
  if (!updated || !failureNeedsAlert(updated, now)) return updated;
  // Claim the alert first so two concurrent runs cannot both send it.
  const [claimed] = await db.update(calendarFeeds).set({ failureAlertedAt: now })
    .where(and(eq(calendarFeeds.id, feed.id), sql`${calendarFeeds.failureAlertedAt} is null`)).returning({ id: calendarFeeds.id });
  if (claimed) {
    const [p] = await db.select({ address: properties.address, unitLabel: properties.unitLabel }).from(properties).where(eq(properties.id, feed.propertyId));
    await notifyAdmins({ type: "assignment", email: true, url: `/admin/properties/${feed.propertyId}`,
      eventIdentity: `calendar-sync-error:${feed.id}:${updated.failingSince?.toISOString()}`,
      title: "Calendar Sync Error",
      message: `${p ? unitName(p) : "A unit"}: its calendar has failed ${updated.consecutiveFailures} time(s) in a row (${error}). Existing cleans are kept; nothing is canceled until the calendar syncs again.` });
  }
  return updated;
}

/** IC-15: another unit whose active feed has the same URL. */
export async function duplicateFeedUnit(propertyId: string, url: string) {
  const [other] = await db.select({ propertyId: calendarFeeds.propertyId, address: properties.address, unitLabel: properties.unitLabel })
    .from(calendarFeeds).innerJoin(properties, eq(properties.id, calendarFeeds.propertyId))
    .where(and(eq(calendarFeeds.normalizedUrl, normalizeCalendarUrl(url)), eq(calendarFeeds.state, "active"),
      ne(calendarFeeds.propertyId, propertyId), ne(properties.setupStatus, "archived")));
  return other ?? null;
}

/** For the unit page: feed source, last success and Sync Error state. */
export async function feedStatus(propertyId: string) {
  const feed = await activeFeed(propertyId);
  const [p] = await db.select({ multiPlatformListing: properties.multiPlatformListing, iCalUrl: properties.iCalUrl, setupStatus: properties.setupStatus })
    .from(properties).where(eq(properties.id, propertyId));
  return {
    url: feed?.url ?? p?.iCalUrl ?? null,
    source: feed?.source ?? null,
    blockHandling: feed ? (p?.multiPlatformListing ? "create_all" : feed.blockHandling) : null,
    lastSuccessAt: feed?.lastSuccessAt ?? null,
    syncError: feed && feed.consecutiveFailures > 0 ? { message: feed.lastError, since: feed.failingSince, failures: feed.consecutiveFailures } : null,
    multiPlatformListing: !!p?.multiPlatformListing,
    setupStatus: p?.setupStatus ?? null,
  };
}

/** B-D9 / M2-Q1: admin switch; a multi-platform listing creates a clean for every event. */
export async function setMultiPlatformListing(propertyId: string, enabled: boolean, adminId: string, reason: string, requestId: string) {
  return db.transaction(async (tx) => {
    await lockRequest(tx, requestId);
    if (await priorRequest(tx, requestId)) return { multiPlatformListing: enabled, replay: true };
    const [p] = await tx.select({ value: properties.multiPlatformListing }).from(properties).where(eq(properties.id, propertyId)).for("update");
    if (!p) throw new CalendarError("Unit not found.", 404);
    if (p.value === enabled) return { multiPlatformListing: enabled, replay: false };
    await tx.update(properties).set({ multiPlatformListing: enabled, updatedAt: new Date() }).where(eq(properties.id, propertyId));
    await writeAdminAudit(tx, { actor: adminId, entity: "property", entityId: propertyId, action: "multi_platform_listing",
      before: { multiPlatformListing: p.value }, after: { multiPlatformListing: enabled }, reason, requestId });
    return { multiPlatformListing: enabled, replay: false };
  });
}

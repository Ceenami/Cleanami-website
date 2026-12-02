import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/db";
import { calendarFeedChanges, calendarJobLinks, jobOperationAudit, properties, subscriptions } from "@/db/schemas";
import { and, eq, sql } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { fetchCalendarEvents } from "@/lib/services/iCal/fetch-calendar";
import { ICalService, type CalendarSyncContext, type CalendarSyncIssue } from "@/lib/services/iCal/ical.service";
import { requireServiceableProperty } from "@/lib/properties/serviceable";
import { rows } from "@/lib/services/assignment/priority-transitions";
import { getExecutionContract } from "@/lib/services/job-execution-contract";
import { cancelExecutionJob } from "@/lib/services/payment/execution-cancellation";
import { cancelJobAsAdmin } from "@/lib/services/customer-cancellation.service";
import { notifyCleaner } from "@/lib/services/notifications/notify";
import { writeAdminAudit } from "@/lib/services/portfolio/audit";
import {
  createsClean, normalizeEvents, planEvents, sameSchedule, scheduleOf, toRow,
  type CalEvent, type PlannedEvent, type Schedule,
} from "@/lib/calendar/events";
import { assessFeedHealth } from "@/lib/calendar/health";
import { matchReplacement, type MatchResult, type OldJob } from "@/lib/calendar/matching";
import { defaultBlockHandling, effectiveBlockHandling } from "@/lib/calendar/source-rules";
import { detectFeedSource, normalizeCalendarUrl } from "@/lib/calendar/url";
import { EXECUTION_ZONE } from "@/lib/jobs/execution-policy";
import type { CalendarFeed, DiscrepancyCandidate } from "@/db/schemas";
import { activeFeed, duplicateFeedUnit, insertFeed, loadSnapshot, recordFeedFailure, recordFeedSuccess, retireFeed } from "./feeds.service";
import { notifyPendingDiscrepancies, openDiscrepancy, rematchDiscrepancy, resolveReturned, unresolvedByJob, type DiscrepancyKind } from "./discrepancy.service";
import { moveCalendarJob } from "./move";
import { CalendarError, easternDay, unitName } from "./shared";

/**
 * Phase 3B M2: one reconcile pass per unit (PRD §8.4, §8.5; N-B1-N-B5, D01.4-5,
 * D03.3b-c). Replaces the old detect-then-sync pair, whose detector hard-deleted
 * jobs (T-08) and compared frozen composite UIDs that a moved booking no longer has.
 *
 * Order: fetch once → classify → health guard (Sync Error = no changes) → snapshot →
 * same reservation: move in place → gone reservation (future, not started only):
 * cancel-not-delete when nobody is committed, else review → new stays: create jobs.
 * Rules that never bend: sync never deletes a job; pinned jobs and jobs under review
 * are left alone; past, started and completed jobs are never touched (IC-28).
 */
type JobRow = {
  id: string; status: string; check_in_time: Date; check_out_time: Date; payment_intent_id: string | null;
  payment_status: string | null; calendar_event_uid: string; created_at: Date; raw_key: string; feed_id: string | null;
  pinned: boolean; started: boolean; staffed: boolean; accepted: boolean;
};
type UnitProperty = NonNullable<Awaited<ReturnType<typeof loadUnit>>>;
export type ReconcileSummary = {
  success: boolean; message: string; syncError?: string; totalSynced: number; totalCreated: number;
  moved: number; released: number; canceled: number; reviewsOpened: number; issues: CalendarSyncIssue[];
};

const empty = (message: string, success = true): ReconcileSummary =>
  ({ success, message, totalSynced: 0, totalCreated: 0, moved: 0, released: 0, canceled: 0, reviewsOpened: 0, issues: [] });

async function loadUnit(propertyId: string) {
  return db.query.properties.findFirst({ where: eq(properties.id, propertyId), with: { checklistFiles: true } });
}

async function loadJobs(propertyId: string): Promise<JobRow[]> {
  return rows<JobRow>(await db.execute(sql`
    select j.id, j.status::text status, j.check_in_time, j.check_out_time, j.payment_intent_id, j.payment_status::text payment_status,
      j.calendar_event_uid, j.created_at, l.raw_key, l.feed_id, (l.pinned_at is not null) pinned,
      exists(select 1 from evidence_packets e where e.job_id=j.id and e.gps_check_in_timestamp is not null) started,
      exists(select 1 from jobs_to_cleaners x where x.job_id=j.id) staffed,
      exists(select 1 from assignment_offers o where o.job_id=j.id and o.state='accepted') accepted
    from jobs j join calendar_job_links l on l.job_id=j.id
    -- Calendar jobs only: manual/one-off jobs carry synthetic UIDs (T-08).
    where l.property_id=${propertyId}::uuid and j.job_source='ical'`)).map((j) => ({
    ...j, check_in_time: new Date(j.check_in_time), check_out_time: new Date(j.check_out_time), created_at: new Date(j.created_at),
  }));
}

/** Future and not started: the only jobs calendar changes may act on (B-D14). */
const isFutureLive = (j: JobRow, now: Date) =>
  ["unassigned", "assigned"].includes(j.status) && +j.check_in_time > +now && !j.started;

/** B-D14: nobody is committed and no money is attached, so a removal cancels. */
const isRemovable = (j: JobRow) =>
  j.status === "unassigned" && !j.staffed && !j.accepted && !j.payment_intent_id && !j.payment_status && !j.pinned;

const snapshotOf = (j: JobRow, extra: Record<string, unknown> = {}) => ({
  checkInTime: j.check_in_time.toISOString(), checkOutTime: j.check_out_time.toISOString(), status: j.status, ...extra,
});
const candidateOf = (e: PlannedEvent, s: Schedule | null): DiscrepancyCandidate =>
  ({ key: e.key, cleanDay: e.cleanDay, start: s?.start.toISOString() ?? "", deadline: s?.deadline.toISOString() ?? "" });

/** Entry point for sync (cron, admin "sync now", activation). */
export async function reconcileUnitCalendar(input: { context: CalendarSyncContext; now: Date; trigger: "sync" }): Promise<ReconcileSummary> {
  const found = await loadUnit(input.context.propertyId);
  if (!found) return empty("Property not found.", false);
  // 0076: only active units get jobs (the DB guard refuses the rest).
  if (found.setupStatus !== "active") return empty(`Unit is ${found.setupStatus}; calendar not synced.`, false);
  let feed = await activeFeed(found.id);
  const url = found.iCalUrl?.trim() || null;
  if (!url) {
    if (feed) await retireFeed(db, feed.id, "property-edit:url-cleared");
    return empty("No calendar URL for this unit.", false);
  }
  if (feed && normalizeCalendarUrl(feed.url) !== normalizeCalendarUrl(url)) {
    // A writer outside the feed service changed the URL: reconcile it as a
    // replacement (reviews, never cancellations), exactly as the preview flow would.
    return applyFeedChangeInternal({ property: found, url, actor: "property-edit", context: input.context, now: input.now });
  }
  if (!feed) {
    // Two first syncs can race (cron and "Sync now"); the loser uses the winner's feed.
    try { feed = await insertFeed(db, { propertyId: found.id, url, source: "unknown", actor: "sync" }); }
    catch (error) { feed = await activeFeed(found.id); if (!feed) throw error; }
  }
  return runPass({ property: found, feed, context: input.context, now: input.now });
}

/** B-D9: identified sources skip blocks unless the listing is multi-platform. */
function handlingFor(source: CalendarFeed["source"], stored: CalendarFeed["blockHandling"] | null, multiPlatform: boolean) {
  return effectiveBlockHandling({ blockHandling: stored ?? defaultBlockHandling(source) }, multiPlatform);
}

async function fetchPlanned(url: string, feedSource: CalendarFeed["source"]) {
  const fetched = await fetchCalendarEvents(url);
  if (!fetched.ok) return { ok: false as const, error: fetched.error };
  const source = feedSource === "unknown" ? detectFeedSource(url, fetched.events.map((e) => String(e.uid ?? ""))) : feedSource;
  const normalized = normalizeEvents(fetched.events, source);
  return { ok: true as const, rawCount: fetched.events.length, source, events: normalized.events, issues: normalized.issues, planned: planEvents(normalized.events) };
}

async function runPass(input: { property: UnitProperty; feed: CalendarFeed; context: CalendarSyncContext | null; now: Date }): Promise<ReconcileSummary> {
  const { property, feed, now } = input;
  const got = await fetchPlanned(feed.url, feed.source);
  if (!got.ok) {
    await recordFeedFailure(feed, got.error, now);
    return { ...empty(`Calendar Sync Error: ${got.error}`, false), syncError: got.error };
  }
  const jobsNow = await loadJobs(property.id);
  const future = jobsNow.filter((j) => isFutureLive(j, now));
  const presentKeys = new Set(got.planned.map((e) => e.key));
  const cancelledKeys = new Set(got.events.filter((e) => e.classification === "cancelled").map((e) => e.key));
  const health = assessFeedHealth({ rawEventCount: got.rawCount, futureJobKeys: future.filter((j) => !j.pinned).map((j) => j.raw_key), presentKeys, cancelledKeys });
  if (!health.ok) {
    await recordFeedFailure(feed, health.error, now);
    return { ...empty(`Calendar Sync Error: ${health.error}`, false), syncError: health.error };
  }
  const previous = planEvents(await loadSnapshot(feed.id));
  const handling = handlingFor(feed.source === "unknown" ? got.source : feed.source, feed.source === "unknown" ? null : feed.blockHandling, property.multiPlatformListing);
  const summary = await applyPlan({
    property, feedId: feed.id, context: input.context, now, jobsNow, planned: got.planned, previous, handling, feedChangeId: null, matches: null,
  });
  // After the plan: if a run stops part-way, the next run still sees the same
  // change against the old snapshot and finishes it (moves and reviews are idempotent).
  await recordFeedSuccess(feed, got.events, got.source, now);
  summary.issues.unshift(...got.issues);
  await notifyPendingDiscrepancies(property.id).catch(() => 0);
  return summary;
}

/**
 * Shared by sync and replacement. `matches` is set only for a replacement: then
 * old jobs follow FR-A5.2 (re-match or review) and are never canceled.
 */
async function applyPlan(input: {
  property: UnitProperty; feedId: string; context: CalendarSyncContext | null; now: Date; jobsNow: JobRow[];
  planned: PlannedEvent[]; previous: PlannedEvent[]; handling: "skip_identified" | "create_all";
  feedChangeId: string | null; matches: MatchResult[] | null;
}): Promise<ReconcileSummary> {
  const { property, now, planned } = input;
  const s: ReconcileSummary = { ...empty("") };
  const byKey = new Map(planned.map((e) => [e.key, e]));
  const prevByKey = new Map(input.previous.map((e) => [e.key, e]));
  const reviews = await unresolvedByJob(property.id);
  const held = new Set<string>();
  for (const d of reviews.values()) if (d.kind === "ambiguous_match") for (const c of d.candidates ?? []) held.add(c.key);
  const open = async (job: JobRow, kind: DiscrepancyKind, extra: Record<string, unknown>, candidates: DiscrepancyCandidate[] = []) => {
    const id = await openDiscrepancy(db, { propertyId: property.id, jobId: job.id, kind, oldSnapshot: snapshotOf(job, extra), candidates, feedChangeId: input.feedChangeId });
    if (id) { s.reviewsOpened++; reviews.set(job.id, { id, job_id: job.id, kind, state: "open", candidates }); }
  };
  const moveTo = async (job: JobRow, target: Schedule | null, why: Record<string, unknown>) => {
    if (target && +job.check_in_time === +target.start && +job.check_out_time === +target.deadline) return;
    if (!target) return open(job, "date_changed_issued", { ...why, reason: "The new booking leaves no cleaning window" });
    // M2-Q4: an authorization is tied to its date window; an admin decides.
    if (job.payment_status === "authorized") return open(job, "date_changed_issued", { ...why, to: target, reason: "Payment authorization exists" });
    const result = await moveCalendarJob(job.id, target, `calendar:${input.feedId}`, now);
    if (result.kind === "moved") s.moved++;
    else if (result.kind === "released") { s.moved++; s.released++; }
    else if (result.kind === "refused") await open(job, "date_changed_issued", { ...why, to: target, reason: result.reason.slice(0, 300) });
  };

  const future = input.jobsNow.filter((j) => isFutureLive(j, now));
  const groups = new Map<string, JobRow[]>();
  for (const j of future) groups.set(j.raw_key, [...(groups.get(j.raw_key) ?? []), j]);
  const gone: JobRow[] = [];

  if (input.matches) {
    // FR-A5.2: replacement. Same key behaves like a sync; the rest re-match or go to review.
    const jobById = new Map(future.map((j) => [j.id, j]));
    for (const m of input.matches) {
      const job = jobById.get(m.jobId);
      if (!job || job.pinned || reviews.has(job.id)) continue;
      if (m.kind === "same_key" || m.kind === "confident") {
        const e = byKey.get(m.key)!;
        await db.update(calendarJobLinks).set({ rawKey: e.key, feedId: input.feedId, updatedAt: new Date() }).where(eq(calendarJobLinks.jobId, job.id));
        job.raw_key = e.key;
        await moveTo(job, scheduleOf(e, property), { match: m.kind });
      } else if (m.kind === "ambiguous") {
        const cands = m.keys.map((k) => byKey.get(k)!).filter(Boolean);
        for (const c of cands) held.add(c.key);
        await open(job, "ambiguous_match", { match: "ambiguous" }, cands.map((c) => candidateOf(c, scheduleOf(c, property))));
      } else {
        await open(job, "missing_from_new_feed", { match: "missing" });
      }
    }
  } else {
    for (const [key, group] of groups) {
      const e = byKey.get(key);
      if (!e) { gone.push(...group); continue; }
      const target = scheduleOf(e, property);
      // Legacy duplicates of one reservation: keep the one on the booking's schedule
      // (else the oldest); the others are stale copies and are handled as removed.
      const sorted = [...group].sort((a, b) => Number(sameSchedule(target, { start: b.check_in_time, deadline: b.check_out_time }))
        - Number(sameSchedule(target, { start: a.check_in_time, deadline: a.check_out_time })) || +a.created_at - +b.created_at);
      const [primary, ...stale] = sorted;
      gone.push(...stale);
      const review = reviews.get(primary.id);
      if (review && review.state === "open" && (review.kind === "missing_assigned" || review.kind === "missing_from_new_feed")) {
        await resolveReturned(review.id);
        reviews.delete(primary.id);
      }
      if (primary.pinned || reviews.has(primary.id)) continue;
      // §8.4.3: act only on a change the feed itself made since the last healthy run.
      const prev = prevByKey.get(key);
      if (!prev || sameSchedule(scheduleOf(prev, property), target)) continue;
      await moveTo(primary, target, { from: { start: primary.check_in_time, deadline: primary.check_out_time }, reservationChanged: true });
    }
    // §8.4.6 / B-D14: gone from a healthy feed (or explicitly cancelled in it).
    for (const job of gone) {
      if (job.pinned || reviews.has(job.id)) continue;
      // Still linked to a replaced feed: a replacement that did not finish matching it.
      // FR-A5.1/N-B3: such jobs are reviewed, never canceled automatically.
      if (job.feed_id && job.feed_id !== input.feedId) {
        await open(job, "missing_from_new_feed", { reason: "Not matched to the replacement calendar" });
        continue;
      }
      if (isRemovable(job)) {
        if (await cancelFromCalendar(job, property)) s.canceled++;
        else await open(job, "missing_assigned", { reason: "Automatic cancellation was refused" });
      } else {
        await open(job, "missing_assigned", { reason: "The booking is no longer in the calendar" });
      }
    }
  }

  // New stays (N-B3 "Create legitimate new future jobs through existing rules").
  const allKeys = new Set(input.jobsNow.map((j) => j.raw_key));
  const toCreate = planned.filter((e) => createsClean(e.classification, input.handling) && !allKeys.has(e.key) && !held.has(e.key));
  if (input.context && toCreate.length) {
    const unit = requireServiceableProperty(property);
    const created = await new ICalService(db).createJobs(toCreate, input.context, unit, now);
    s.totalCreated = created.totalCreated;
    s.issues.push(...created.issues);
  }
  s.totalSynced = s.totalCreated + future.length;
  s.success = true;
  s.message = [`Created ${s.totalCreated}`, `moved ${s.moved}`, `canceled ${s.canceled}`, `reviews opened ${s.reviewsOpened}`,
    s.issues.length ? `${s.issues.length} booking(s) need review` : ""].filter(Boolean).join("; ") + ".";
  return s;
}

/**
 * B-D14: cancel (never delete) through the existing cancellation path as a fee-free
 * business cancellation (M2-Q5), tell the customer which unit and date, and withdraw
 * pending offers with a notice to each offered cleaner.
 */
async function cancelFromCalendar(job: JobRow, property: UnitProperty): Promise<boolean> {
  const offered = rows<{ cleaner_id: string }>(await db.execute(sql`
    update assignment_offers set state='revoked', revoked_at=clock_timestamp(), reason='calendar_event_removed'
    where job_id=${job.id}::uuid and state='pending' returning cleaner_id`));
  const unit = unitName(property);
  const day = easternDay(job.check_in_time);
  try {
    if (await getExecutionContract(job.id)) {
      await cancelExecutionJob(job.id, "admin", { actor: "calendar-sync",
        notice: `The guest booking for ${unit} on ${day} was removed from your calendar, so this clean was canceled.` });
      await db.insert(jobOperationAudit).values({ jobId: job.id, operation: "calendar_event_removed", identity: "once", actor: "calendar-sync" }).onConflictDoNothing();
    } else {
      await cancelJobAsAdmin(job.id);
    }
  } catch (error) {
    console.error("[calendar] cancellation refused; opening review", job.id, error);
    return false;
  }
  for (const { cleaner_id } of offered)
    await notifyCleaner({ cleanerId: cleaner_id, type: "assignment", jobId: job.id, title: "Offer withdrawn",
      message: `The clean at ${property.address} on ${day} was canceled because the guest booking was removed. The offer is withdrawn.` }).catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Attach / replace (§8.4.9, FR-A5.1): preview, then apply with the preview's token.

export type FeedChangePreview = {
  token: string; source: string; blockHandling: string; events: number; reservations: number; blocks: number;
  blocksSkipped: number; cancelledIgnored: number; invalidEvents: number; jobsToCreate: number;
  reconciliation: { kept: number; rematched: number; ambiguous: number; missing: number; pinned: number };
  duplicateOf: string | null; warnings: string[];
};

async function computeChange(property: UnitProperty, url: string, now: Date) {
  const old = await activeFeed(property.id);
  const got = await fetchPlanned(url, "unknown");
  if (!got.ok) throw new CalendarError(`This calendar could not be used: ${got.error}`, 400);
  const handling = handlingFor(got.source, null, property.multiPlatformListing);
  const jobsNow = await loadJobs(property.id);
  const future = jobsNow.filter((j) => isFutureLive(j, now));
  const oldPlanned = old ? planEvents(await loadSnapshot(old.id)) : [];
  const oldByKey = new Map(oldPlanned.map((e) => [e.key, e]));
  const oldJobs: OldJob[] = future.filter((j) => !j.pinned).map((j) => {
    const e = oldByKey.get(j.raw_key);
    return { jobId: j.id, key: j.raw_key, known: !!e, cleanDay: e?.cleanDay ?? formatInTimeZone(j.check_in_time, EXECUTION_ZONE, "yyyy-MM-dd"), nextArrivalDay: e?.nextArrivalDay ?? null };
  });
  const matches = matchReplacement(oldJobs, got.planned);
  const claimed = new Set(matches.flatMap((m) => (m.kind === "ambiguous" ? m.keys : "key" in m ? [m.key] : [])));
  const allKeys = new Set(jobsNow.map((j) => j.raw_key));
  const today = formatInTimeZone(now, EXECUTION_ZONE, "yyyy-MM-dd");
  const creatable = got.planned.filter((e) => createsClean(e.classification, handling) && !allKeys.has(e.key) && !claimed.has(e.key) && e.cleanDay >= today);
  const dup = await duplicateFeedUnit(property.id, url);
  const count = (k: MatchResult["kind"]) => matches.filter((m) => m.kind === k).length;
  const warnings: string[] = [];
  if (got.rawCount === 0 && future.length) warnings.push("The new calendar has no bookings; every upcoming clean will need review.");
  if (got.source !== "airbnb" && got.source !== "vrbo") warnings.push("Blocked dates cannot be recognised for this calendar type, so every event gets a clean.");
  const preview: Omit<FeedChangePreview, "token"> = {
    source: got.source, blockHandling: handling, events: got.rawCount,
    reservations: got.planned.filter((e) => e.classification === "reservation" || e.classification === "unknown").length,
    blocks: got.planned.filter((e) => e.classification === "block").length,
    blocksSkipped: handling === "skip_identified" ? got.planned.filter((e) => e.classification === "block").length : 0,
    cancelledIgnored: got.events.filter((e) => e.classification === "cancelled").length, invalidEvents: got.issues.length,
    jobsToCreate: creatable.length,
    reconciliation: { kept: count("same_key"), rematched: count("confident"), ambiguous: count("ambiguous"), missing: count("missing"), pinned: future.filter((j) => j.pinned).length },
    duplicateOf: dup ? unitName(dup) : null, warnings,
  };
  const token = createHash("sha256").update(JSON.stringify({ propertyId: property.id, url: url.trim(), old: old?.id ?? null, matches, preview })).digest("hex");
  return { old, got, matches, oldPlanned, future, preview: { ...preview, token }, handling, jobsNow };
}

/**
 * The server fetches this URL, so only public https hosts are accepted: no IP
 * literals, localhost or single-label/internal names (SSRF). Responses are capped,
 * time-limited and never echoed (fetch-calendar.ts).
 */
export async function assertCalendarUrl(url: string) {
  const value = url.trim().replace(/^webcal:\/\//i, "https://");
  let host = "";
  try { const u = new URL(value); if (u.protocol === "https:" && !u.username && !u.password) host = u.hostname.toLowerCase(); } catch { /* invalid */ }
  const internal = !host || !host.includes(".") || /^\[|^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    || /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host);
  if (internal || value.length > 2000) throw new CalendarError("Enter the calendar's public https:// (or webcal://) link.", 400);
  return value;
}

export async function previewFeedChange(propertyId: string, url: string, now = new Date()): Promise<FeedChangePreview> {
  const property = await loadUnit(propertyId);
  if (!property || property.setupStatus !== "active") throw new CalendarError("Only an active unit's calendar can be attached or replaced here.", 409);
  return (await computeChange(property, await assertCalendarUrl(url), now)).preview;
}

/**
 * Applies a reviewed preview. The token must match a fresh recomputation, so what
 * the person confirmed is what happens. A URL already active on another unit is
 * refused for customers and needs an audited reason from an admin (M2-Q8).
 */
export async function applyFeedChange(input: {
  propertyId: string; url: string; token: string; actor: { kind: "admin"; actorId: string } | { kind: "customer"; customerId: string };
  duplicateReason?: string; requestId: string; now?: Date;
}) {
  const property = await loadUnit(input.propertyId);
  if (!property || property.setupStatus !== "active") throw new CalendarError("Only an active unit's calendar can be attached or replaced here.", 409);
  const url = await assertCalendarUrl(input.url);
  const now = input.now ?? new Date();
  const change = await computeChange(property, url, now);
  if (change.preview.token !== input.token) throw new CalendarError("The calendar changed since the preview. Review it again before confirming.", 409);
  const actorName = input.actor.kind === "admin" ? input.actor.actorId : `customer:${input.actor.customerId}`;
  if (change.preview.duplicateOf) {
    if (input.actor.kind !== "admin") throw new CalendarError("This calendar link is already used by another unit. Each unit needs its own calendar.", 409);
    if (!input.duplicateReason || input.duplicateReason.trim().length < 5) throw new CalendarError(`This link is already used by ${change.preview.duplicateOf}. Give a reason to use it here as well.`, 409);
  }
  const context = await activeContext(property.id);
  return applyFeedChangeInternal({ property, url, actor: actorName, context, now, change, duplicateReason: input.duplicateReason, requestId: input.requestId });
}

async function activeContext(propertyId: string): Promise<CalendarSyncContext | null> {
  const [s] = await db.select().from(subscriptions).where(and(eq(subscriptions.propertyId, propertyId), eq(subscriptions.status, "active")));
  const [p] = await db.select({ url: properties.iCalUrl }).from(properties).where(eq(properties.id, propertyId));
  return s ? { subscriptionId: s.id, propertyId, iCalUrl: p?.url ?? "", subscriptionStartDate: new Date(s.startDate), subscriptionStartDay: s.startDate } : null;
}

async function applyFeedChangeInternal(input: {
  property: UnitProperty; url: string; actor: string; context: CalendarSyncContext | null; now: Date;
  change?: Awaited<ReturnType<typeof computeChange>>; duplicateReason?: string; requestId?: string;
}): Promise<ReconcileSummary> {
  const change = input.change ?? await computeChange(input.property, input.url, input.now).catch(async (error) => {
    // A URL edited outside the feed service that cannot be read: record a Sync Error
    // on the current feed and change nothing (N-B5).
    const old = await activeFeed(input.property.id);
    if (old) await recordFeedFailure(old, error instanceof Error ? error.message : "Replacement calendar unavailable", input.now);
    throw error;
  });
  const { newFeed, changeId } = await db.transaction(async (tx) => {
    await tx.select({ id: properties.id }).from(properties).where(eq(properties.id, input.property.id)).for("update");
    const current = await activeFeed(input.property.id, tx);
    if ((current?.id ?? null) !== (change.old?.id ?? null)) throw new CalendarError("The calendar changed while this was being saved. Review it again.", 409);
    if (current) await retireFeed(tx, current.id, input.actor);
    const feed = await insertFeed(tx, { propertyId: input.property.id, url: input.url, source: change.got.source, actor: input.actor });
    await tx.update(properties).set({ iCalUrl: input.url, updatedAt: new Date() }).where(eq(properties.id, input.property.id));
    const [record] = await tx.insert(calendarFeedChanges).values({
      propertyId: input.property.id, oldFeedId: current?.id ?? null, newFeedId: feed.id, actor: input.actor,
      oldEvents: change.oldPlanned.map((e) => ({ ...toRow(e), cleanDay: e.cleanDay, nextArrivalDay: e.nextArrivalDay })),
      oldJobs: change.future.map((j) => ({ jobId: j.id, key: j.raw_key, ...snapshotOf(j), pinned: j.pinned })),
      summary: { ...change.preview, token: undefined },
    }).returning({ id: calendarFeedChanges.id });
    await writeAdminAudit(tx, { actor: input.actor, entity: "calendar_feed", entityId: feed.id, action: current ? "replace" : "attach",
      before: current ? { feedId: current.id, url: current.url } : null, after: { feedId: feed.id, url: input.url, source: feed.source },
      reason: input.duplicateReason ? `Duplicate link used deliberately: ${input.duplicateReason.trim()}` : null,
      requestId: input.requestId ?? null });
    return { newFeed: feed, changeId: record.id };
  });
  // Re-read the unit: its URL mirror changed above, and issued-job inserts compare it.
  const property = (await loadUnit(input.property.id)) ?? input.property;
  const summary = await applyPlan({
    property, feedId: newFeed.id, context: input.context, now: input.now, jobsNow: change.jobsNow,
    planned: change.got.planned, previous: [], handling: change.handling, feedChangeId: changeId, matches: change.matches,
  });
  await recordFeedSuccess(newFeed, change.got.events, change.got.source, input.now);
  await notifyPendingDiscrepancies(input.property.id).catch(() => 0);
  summary.issues.unshift(...change.got.issues);
  return summary;
}

export type { CalEvent };

/**
 * FR-A5.5 admin re-match: the target is one event of the unit's active feed, read
 * from its stored snapshot (never from the browser), and the job moves in place.
 */
export async function rematchToFeedEvent(discrepancyId: string, adminId: string, key: string, reason: string, requestId: string) {
  const [d] = rows<{ property_id: string }>(await db.execute(sql`select property_id from calendar_discrepancies where id=${discrepancyId}::uuid`));
  if (!d) throw new CalendarError("Review not found.", 404);
  const feed = await activeFeed(d.property_id);
  const property = await loadUnit(d.property_id);
  if (!feed || !property) throw new CalendarError("This unit has no active calendar to match against.");
  const event = planEvents(await loadSnapshot(feed.id)).find((e) => e.key === key);
  if (!event) throw new CalendarError("That booking is not in the unit's current calendar.");
  const target = scheduleOf(event, property);
  if (!target) throw new CalendarError("That booking leaves no cleaning window; resolve it another way.");
  return rematchDiscrepancy(discrepancyId, adminId, { key, target, feedId: feed.id }, reason, requestId);
}

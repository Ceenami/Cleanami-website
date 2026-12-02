import "server-only";

import { insertIssuedJobs, PropertyChangedDuringSyncError } from "@/lib/services/job-execution-contract";
import { readServiceNotBefore, readSubscriptionTerm, withinRecordedTerm } from "@/lib/services/subscription-term.service";
import { calendarDay, rentalSchedule } from "@/lib/jobs/execution-policy";
import { compositeUid, type PlannedEvent } from "@/lib/calendar/events";
import { reconcileUnitCalendar } from "@/lib/services/calendar/reconcile.service";
import { firstCleanFloor, gateEventsByCleanDay } from "@/lib/jobs/first-clean-gate";
import { toEasternDateString } from "@/lib/time/eastern";
import type { Database } from "@/db";
import { schema } from "@/db";
import { jobs } from "@/db/schemas";
import { and, eq } from "drizzle-orm";
import type { VEvent } from "node-ical";
import { fromZonedTime } from "date-fns-tz";
import { sql } from "drizzle-orm";
import { cadenceDays, planDrains } from "@/lib/pricing/drain-cadence";
import { DRAIN_HAPPENS_SQL } from "@/lib/pricing/drain-jobs";
import {
  calculateJobStaffing,
  type HotTubTimeAdditions,
} from "@/lib/pricing/staffing-logic";
import { loadHotTubTimeAdditions } from "@/lib/pricing/hot-tub-time";
import { issuePropertyChecklist } from "@/lib/services/property-checklists";

type NewJob = typeof jobs.$inferInsert;
type DrizzleDb = Database;

const IANA_TIMEZONE = "America/New_York";
const DEFAULT_CHECKOUT_TIME = "T09:00:00"; // 9:00 AM
const BATCH_SIZE = 100;

const isDateOnly = (event: { datetype?: string }): boolean => {
  return event.datetype === "date";
};

const createFloridaDate = (date: Date, timeStr: string): Date => {
  const offsetHours = date.getUTCHours();
  let normalizedDate = date;
  // Adjust for potential timezone offsets in date-only events
  if (offsetHours > 0 && offsetHours <= 14) {
    normalizedDate = new Date(date.getTime() - offsetHours * 60 * 60 * 1000);
  }

  const year = normalizedDate.getUTCFullYear();
  const month = normalizedDate.getUTCMonth() + 1;
  const day = normalizedDate.getUTCDate();

  const dateOnlyStr = `${year}-${String(month).padStart(2, "0")}-${String(
    day,
  ).padStart(2, "0")}`;

  const localTimeStr = `${dateOnlyStr}${timeStr}`;
  const utcDate = fromZonedTime(localTimeStr, IANA_TIMEZONE);

  return utcDate;
};

/**
 * Keep the legacy 09:00 anchor in calendar IDs even when a booking's start moves.
 * Cancellation detection must still recognize the same event after a time edit.
 */
export const getEventJobStartTime = (event: { end: Date; datetype?: string }): Date =>
  isDateOnly(event)
    ? createFloridaDate(new Date(`${calendarDay(event.end)}T00:00:00Z`), DEFAULT_CHECKOUT_TIME)
    : event.end;

/**
 * Composite calendar UID stored on each job: `${event.uid}_${jobStartISO}`.
 * Cancellation detection MUST compute the current calendar's keys with this
 * same function, or it will compare composite-vs-raw and wrongly flag every
 * job as cancelled (BUG-A).
 */
export const getEventCompositeUid = (event: VEvent): string =>
  `${event.uid}_${getEventJobStartTime(event).toISOString()}`;

type SyncInput = {
  subscriptionId?: string;
  propertyId?: string;
};

type SyncOptions = {
  /** Sync clock. Tests inject it; production uses the current time. */
  now?: Date;
};

/** What job creation needs to know about the unit's live subscription. */
export type CalendarSyncContext = {
  subscriptionId: string;
  propertyId: string;
  iCalUrl: string;
  subscriptionStartDate: Date;
  /** `subscriptions.start_date` as stored (YYYY-MM-DD). */
  subscriptionStartDay: string;
};

export type PropertyDetails = {
  id: string;
  iCalUrl: string | null;
  defaultCheckOutTime?: string | null;
  defaultCheckInTime?: string | null;
  bedCount: number;
  bathCount: string;
  sqFt: number | null;
  laundryType: string; // 'in_unit' | 'off_site'
  laundryLoads: number | null;
  hotTubServiceLevel: boolean;
  hotTubDrainCadence: string | null;
  /** 3B M3 drain cadence (M3-Q3): a drain needs a hot tub, the drain service and a cadence. */
  hasHotTub?: boolean;
  hotTubDrain?: boolean;
  /** 0082 anchor: Eastern day of the last drain with complete final evidence. */
  lastDrainCompletedAt?: string | null;
  useDefaultChecklist: boolean;
  checklistFiles: {
    id: string;
    fileName: string;
    storagePath: string | null;
    sourceUrl: string | null;
  }[];
};

type CalculatedJobDetails = ReturnType<typeof calculateJobStaffing>;

/** A booking that could not become a job this run. The rest of the feed still syncs. */
export type CalendarSyncIssue = { event: string; error: string };

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Unknown error";

/**
 * Calendar job creation. Phase 3B M2: fetching, classification, identity, moves,
 * removals and the feed health guard live in `lib/services/calendar/reconcile.service.ts`,
 * which hands this class only the stays that need a new job.
 */
export class ICalService {
  private db: DrizzleDb;

  constructor(db: DrizzleDb) {
    this.db = db;
  }

  /** One unit's full calendar pass (fetch, health guard, moves, removals, new jobs). */
  public async syncCalendar(args: SyncInput, options: SyncOptions = {}) {
    console.log(`Starting calendar sync with args:`, args);
    const contextResult = await this.getContext(args);
    if (!contextResult.success || !contextResult.data) {
      return { success: false, message: contextResult.message };
    }
    // Static import with a call-time-only cycle (reconcile uses createJobs below).
    return reconcileUnitCalendar({ context: contextResult.data, now: options.now ?? new Date(), trigger: "sync" });
  }

  public async getContext(
    args: SyncInput,
  ): Promise<{ success: boolean; data?: CalendarSyncContext; message?: string }> {
    const { subscriptionId, propertyId } = args;

    if (subscriptionId) {
      const subscription = await this.db.query.subscriptions.findFirst({
        where: eq(schema.subscriptions.id, subscriptionId),
        with: { property: true },
      });
      if (!subscription)
        return { success: false, message: "Subscription not found." };
      if (await readSubscriptionTerm(subscription.id, this.db) && subscription.status !== "active") return { success: false, message: "Recorded subscription term is not active." };
      if (!subscription.property?.iCalUrl)
        return {
          success: false,
          message: "No iCal URL found for the subscription's property.",
        };

      return {
        success: true,
        data: {
          subscriptionId: subscription.id,
          propertyId: subscription.propertyId,
          iCalUrl: subscription.property.iCalUrl,
          subscriptionStartDate: new Date(subscription.startDate),
          subscriptionStartDay: subscription.startDate,
        },
      };
    }

    if (propertyId) {
      const property = await this.db.query.properties.findFirst({
        where: eq(schema.properties.id, propertyId),
      });
      if (!property) return { success: false, message: "Property not found." };
      if (!property.iCalUrl)
        return {
          success: false,
          message: "No iCal URL found for this property.",
        };

      const activeSubscription = await this.db.query.subscriptions.findFirst({
        where: and(
          eq(schema.subscriptions.propertyId, propertyId),
          eq(schema.subscriptions.status, "active"),
        ),
      });

      if (!activeSubscription)
        return {
          success: false,
          message: "No active subscription found for this property.",
        };

      return {
        success: true,
        data: {
          subscriptionId: activeSubscription.id,
          propertyId: property.id,
          iCalUrl: property.iCalUrl,
          subscriptionStartDate: new Date(activeSubscription.startDate),
          subscriptionStartDay: activeSubscription.startDate,
        },
      };
    }

    return {
      success: false,
      message: "Either subscriptionId or propertyId must be provided.",
    };
  }

  /**
   * 3B M3 (PRD §8.10): drain-due per clean day for this batch, anchored on the last
   * completed drain and on drains already scheduled on live jobs (lib/pricing/drain-cadence).
   * Replaces the subscription-start modulo window, which could make two consecutive
   * turnovers due and ignored completed drains.
   */
  private async _planDrains(property: PropertyDetails, context: CalendarSyncContext, events: PlannedEvent[]) {
    // The job model carries a drain as the basic service upgraded ('deep_clean'), so a
    // drain also needs the basic service (otherwise the snapshot is 'none').
    const unit = {
      hasHotTub: property.hasHotTub === true && property.hotTubServiceLevel, hotTubDrain: property.hotTubDrain === true,
      cadence: property.hotTubDrainCadence, lastCompletedDrain: property.lastDrainCompletedAt ?? null,
      subscriptionStart: context.subscriptionStartDay,
    };
    if (!unit.hasHotTub || !unit.hotTubDrain || !cadenceDays(unit.cadence)) return new Map<string, boolean>();
    const live = await this.db.execute(sql`select to_char(check_in_time at time zone 'America/New_York', 'YYYY-MM-DD') as day
      from jobs where property_id = ${context.propertyId}::uuid and addons_snapshot->>'hotTubServiceLevel' = 'deep_clean'
        and check_in_time is not null and ${DRAIN_HAPPENS_SQL}`);
    const liveDays = (Array.isArray(live) ? live : (live as { rows?: unknown[] }).rows ?? []).map((r) => String((r as { day: string }).day));
    // Only events that already built (createJobs' first pass) are planned, so an
    // unschedulable booking can neither abort the batch nor take a drain cycle with it.
    const days = events.map((event) => toEasternDateString(rentalSchedule(event, event.next, property).start));
    return planDrains(unit, days, liveDays);
  }

  private _calculateJobDetails(
    property: PropertyDetails,
    isDeepClean: boolean,
    hotTubTimeAdditions?: HotTubTimeAdditions | null,
  ): CalculatedJobDetails {
    return calculateJobStaffing({
      bedCount: property.bedCount,
      bathCount: property.bathCount,
      sqFt: property.sqFt,
      laundryType: property.laundryType,
      hotTubServiceLevel: property.hotTubServiceLevel,
      hotTubDeepClean: isDeepClean,
      hotTubTimeAdditions,
    });
  }

  /**
   * Creates jobs for stays the reconcile pass decided are new. Each stay carries its
   * own next arrival (taken from the full classified list, §8.4.8). The first-clean
   * gate, recorded term, staffing and checklist issue are unchanged from M0a.
   */
  public async createJobs(
    events: PlannedEvent[],
    context: CalendarSyncContext,
    property: PropertyDetails,
    now: Date,
  ) {
    // HOSTED-004: gate on the Eastern clean (checkout) day, not on arrival, and
    // never before the sync day.
    const recordedTerm = await readSubscriptionTerm(context.subscriptionId, this.db);
    const firstCleanDay = firstCleanFloor({
      today: toEasternDateString(now),
      subscriptionStartDate: context.subscriptionStartDay,
      serviceNotBefore: await readServiceNotBefore(context.subscriptionId, this.db),
    });
    const filteredEvents = gateEventsByCleanDay(events, firstCleanDay);
    const issues: CalendarSyncIssue[] = [];
    if (!filteredEvents.length) return { totalCreated: 0, issues };

    // Loaded once for the whole batch rather than per generated job.
    const hotTubTimeAdditions = await loadHotTubTimeAdditions();
    const issuedChecklist = await issuePropertyChecklist(
      { ...property, id: context.propertyId },
      property.checklistFiles,
    );

    // First pass without drains: one unschedulable booking (e.g. a same-day
    // turnover that leaves no cleaning window) must not stop every other booking
    // on this feed. Drains are then planned only over the bookings that build.
    const noDrains = new Map<string, boolean>();
    const buildable = filteredEvents.filter((event) => {
      try {
        this._buildJob(event, { context, property, recordedTerm, hotTubTimeAdditions, issuedChecklist, drainPlan: noDrains });
        return true;
      } catch (error) {
        issues.push({ event: event.key, error: errorText(error) });
        return false;
      }
    });
    const drainPlan = await this._planDrains(property, context, buildable);
    const allJobsToInsert: NewJob[] = buildable.flatMap((event) => {
      try {
        return this._buildJob(event, { context, property, recordedTerm, hotTubTimeAdditions, issuedChecklist, drainPlan });
      } catch (error) {
        // Not expected (it built without the drain); the overdue alert covers a lost drain.
        issues.push({ event: event.key, error: errorText(error) });
        return [];
      }
    });

    let totalCreated = 0;
    for (let i = 0; i < allJobsToInsert.length; i += BATCH_SIZE) {
      const batch = allJobsToInsert.slice(i, i + BATCH_SIZE);
      totalCreated += await this._insertBatch(batch, property, issues);
    }
    return { totalCreated, issues };
  }

  /**
   * Inserts one batch in a single transaction. If it fails, retries row by row
   * so one bad row cannot silently drop the other 99; failures become issues.
   * A concurrent property edit invalidates every row, so that aborts the sync.
   */
  private async _insertBatch(
    batch: NewJob[],
    property: PropertyDetails,
    issues: CalendarSyncIssue[],
  ): Promise<number> {
    const expected = {
      id: property.id,
      iCalUrl: property.iCalUrl,
      defaultCheckInTime: property.defaultCheckInTime ?? null,
      defaultCheckOutTime: property.defaultCheckOutTime ?? null,
    };
    try {
      return (await insertIssuedJobs(this.db, batch, expected)).length;
    } catch (error) {
      if (error instanceof PropertyChangedDuringSyncError) throw error;
      console.error(`Batch insert failed (${batch.length} rows); retrying row by row:`, errorText(error));
    }
    let created = 0;
    for (const row of batch) {
      try {
        created += (await insertIssuedJobs(this.db, [row], expected)).length;
      } catch (error) {
        if (error instanceof PropertyChangedDuringSyncError) throw error;
        issues.push({ event: row.calendarEventUid ?? "unknown event", error: errorText(error) });
      }
    }
    return created;
  }

  private _buildJob(
    event: PlannedEvent,
    {
      context, property, recordedTerm, hotTubTimeAdditions, issuedChecklist, drainPlan,
    }: {
      context: { subscriptionId: string; propertyId: string; subscriptionStartDate: Date };
      property: PropertyDetails;
      recordedTerm: Awaited<ReturnType<typeof readSubscriptionTerm>>;
      hotTubTimeAdditions: Awaited<ReturnType<typeof loadHotTubTimeAdditions>>;
      issuedChecklist: Awaited<ReturnType<typeof issuePropertyChecklist>>;
      drainPlan: Map<string, boolean>;
    },
  ): NewJob[] {
    const { start: jobStartTime, deadline: jobDeadline } = rentalSchedule(
      event,
      event.next,
      property
    );
    if (recordedTerm && !withinRecordedTerm(recordedTerm, jobStartTime)) return [];

    // Calculate details (hours, team size, deep clean status, expected loads)
    const jobDetails = this._calculateJobDetails(
      property,
      drainPlan.get(toEasternDateString(jobStartTime)) === true,
      hotTubTimeAdditions,
    );

    // Legacy composite (global unique dedupe), now on the reservation key: identity
    // for matching lives in calendar_job_links, filled by trigger with this insert.
    const calendarEventUid = compositeUid(event.key, getEventJobStartTime(event), context.propertyId);

    return [{
      subscriptionId: context.subscriptionId,
      propertyId: context.propertyId,
      checkInTime: jobStartTime,
      checkOutTime: jobDeadline,
      calendarEventUid,
      status: "unassigned" as const,
      // 0041 — both already default to exactly these values, so this changes
      // no behaviour. Stated explicitly because the client's document
      // asks every insert path to pass `job_source` rather than lean on
      // the default: a default is a guess about the past, and a job's origin
      // should not depend on which column someone remembered to set.
      serviceType: "vacation_rental_subscription" as const,
      jobSource: "ical" as const,
      expectedHours: jobDetails.expectedHoursPerCleaner.toString(),
      addonsSnapshot: {
        laundryType: property.laundryType,
        laundryLoads: jobDetails.expectedLaundryLoads,
        hotTubServiceLevel: property.hotTubServiceLevel
          ? jobDetails.isDeepClean
            ? "deep_clean"
            : "basic"
          : "none",
        hotTubDrainCadence: property.hotTubDrainCadence,
        teamSize: jobDetails.teamSize,
        propertySize: jobDetails.propertySize,
        requiresManualStaffing: jobDetails.requiresManualStaffing,
        bedroomBathroomTotal: jobDetails.bedroomBathroomTotal,
        baseCleaningHours: jobDetails.baseCleaningHours,
        inUnitLaundryHours: jobDetails.inUnitLaundryHours,
        offSiteLaundryHours: jobDetails.offSiteLaundryHours,
        hotTubHours: jobDetails.hotTubHours,
      },
      checklistSnapshot: issuedChecklist,
    }];
  }
}

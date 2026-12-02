import "server-only";
import { requireServiceableProperty } from "@/lib/properties/serviceable";
import { insertIssuedJobs, PropertyChangedDuringSyncError } from "@/lib/services/job-execution-contract";
import { fetchCalendarEvents } from "@/lib/services/iCal/fetch-calendar";
import { activeEvents } from "@/lib/services/iCal/event-status";
import { readServiceNotBefore, readSubscriptionTerm, withinRecordedTerm } from "@/lib/services/subscription-term.service";
import { calendarDay, rentalSchedule } from "@/lib/jobs/execution-policy";
import { firstCleanFloor, gateEventsByCleanDay } from "@/lib/jobs/first-clean-gate";
import { toEasternDateString } from "@/lib/time/eastern";
import type { Database } from "@/db";
import { schema } from "@/db";
import { jobs } from "@/db/schemas";
import { and, eq } from "drizzle-orm";
import type { VEvent } from "node-ical";
import { fromZonedTime } from "date-fns-tz";
import { differenceInDays, startOfDay } from "date-fns";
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

const isDateOnly = (event: VEvent): boolean => {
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
export const getEventJobStartTime = (event: VEvent): Date =>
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

type SyncContext = {
  subscriptionId: string;
  propertyId: string;
  iCalUrl: string;
  subscriptionStartDate: Date;
  /** `subscriptions.start_date` as stored (YYYY-MM-DD). */
  subscriptionStartDay: string;
};

type PropertyDetails = {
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

export class ICalService {
  private db: DrizzleDb;

  constructor(db: DrizzleDb) {
    this.db = db;
  }

  public async syncCalendar(args: SyncInput, options: SyncOptions = {}) {
    console.log(`Starting calendar sync with args:`, args);

    const contextResult = await this._getContext(args);
    if (!contextResult.success || !contextResult.data) {
      return { success: false, message: contextResult.message };
    }

    const { subscriptionId, propertyId, iCalUrl, subscriptionStartDate, subscriptionStartDay } =
      contextResult.data;

    const fetched = await fetchCalendarEvents(iCalUrl);
    if (!fetched.ok) {
      console.error(`Calendar fetch failed for property ${propertyId}: ${fetched.error}`);
      return { success: false, message: `Failed to fetch or parse calendar: ${fetched.error}` };
    }
    // Cancelled events neither become jobs nor shorten the previous clean's
    // window (the next-arrival deadline).
    const { active: events, cancelled } = activeEvents(fetched.events);

    console.log(`Found ${events.length} events in the calendar (${cancelled} cancelled, ignored).`);
    if (events.length === 0) {
      return {
        success: true,
        message: "Calendar is empty, nothing to sync.",
        totalSynced: 0,
      };
    }

    const found = await this.db.query.properties.findFirst({
      where: eq(schema.properties.id, propertyId),
      with: { checklistFiles: true },
    });

    if (!found) {
      return { success: false, message: "Property not found." };
    }
    // 0076: only active units get jobs (the DB guard refuses the rest). A draft or
    // archived unit is skipped, never half-synced.
    if (found.setupStatus !== "active") {
      return { success: false, message: `Unit is ${found.setupStatus}; calendar not synced.` };
    }
    const property = requireServiceableProperty(found);

    const result = await this._processAndSaveEventsInBatches(
      events,
      {
        subscriptionId,
        propertyId,
        subscriptionStartDate,
        subscriptionStartDay,
      },
      property,
      options.now ?? new Date(),
    );

    console.log(`Sync complete. Total jobs synced: ${result.totalSynced}`);
    if (result.issues.length > 0) {
      console.warn(`Calendar sync for property ${propertyId} left ${result.issues.length} booking(s) for review:`, result.issues);
    }
    return { success: true, ...result };
  }

  private async _getContext(
    args: SyncInput,
  ): Promise<{ success: boolean; data?: SyncContext; message?: string }> {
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

  private _isHotTubDeepCleanDue(
    jobDate: Date,
    startDate: Date,
    cadence: string | null,
  ): boolean {
    if (!cadence) return false;

    const start = startOfDay(startDate);
    const job = startOfDay(jobDate);
    const diffDays = Math.abs(differenceInDays(job, start));

    let cadenceDays = 0;

    switch (cadence) {
      case "4_weeks":
        cadenceDays = 28;
        break;
      case "6_weeks":
        cadenceDays = 42;
        break;
      case "2_months":
        cadenceDays = 56;
        break;
      case "3_months":
        cadenceDays = 84;
        break;
      case "4_months":
        cadenceDays = 112;
        break;
      default:
        console.warn(`Unknown hot tub cadence: ${cadence}`);
        return false;
    }

    if (cadenceDays === 0) return false;

    // The first drain falls at the first cadence boundary. Without the old
    // 7-day buffer, cleans can land in the subscription's first week; days 1-6
    // must not read as "due" (0 % cadence < 7).
    return diffDays >= cadenceDays && diffDays % cadenceDays < 7;
  }

  private _calculateJobDetails(
    property: PropertyDetails,
    jobDate: Date,
    subscriptionStartDate: Date,
    hotTubTimeAdditions?: HotTubTimeAdditions | null,
  ): CalculatedJobDetails {
    const isDeepClean = property.hotTubServiceLevel
      ? this._isHotTubDeepCleanDue(
          jobDate,
          subscriptionStartDate,
          property.hotTubDrainCadence,
        )
      : false;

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

  private async _processAndSaveEventsInBatches(
    events: VEvent[],
    context: {
      subscriptionId: string;
      propertyId: string;
      subscriptionStartDate: Date;
      subscriptionStartDay: string;
    },
    property: PropertyDetails,
    now: Date,
  ) {
    // Sort events
    const sortedEvents = [...events].sort(
      (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
    );

    // HOSTED-004: gate on the Eastern clean (checkout) day, not on arrival, and
    // never before the sync day. The next stay used for each deadline still comes
    // from this gated list.
    const recordedTerm = await readSubscriptionTerm(context.subscriptionId, this.db);
    const firstCleanDay = firstCleanFloor({
      today: toEasternDateString(now),
      subscriptionStartDate: context.subscriptionStartDay,
      serviceNotBefore: await readServiceNotBefore(context.subscriptionId, this.db),
    });
    const filteredEvents = gateEventsByCleanDay(sortedEvents, firstCleanDay);
    console.log(`First-clean gate: cleans from ${firstCleanDay}; ${filteredEvents.length} of ${sortedEvents.length} events eligible.`);

    // Loaded once for the whole batch rather than per generated job.
    const hotTubTimeAdditions = await loadHotTubTimeAdditions();
    const issuedChecklist = await issuePropertyChecklist(
      { ...property, id: context.propertyId },
      property.checklistFiles,
    );

    const existingRows = await this.db.select({ uid: jobs.calendarEventUid }).from(jobs).where(eq(jobs.propertyId, context.propertyId));
    const existingKeys = new Set(existingRows.map(j => j.uid));
    const issues: CalendarSyncIssue[] = [];
    const allJobsToInsert: NewJob[] = filteredEvents.flatMap((event, index) => {
      try {
        return this._buildJob(event, filteredEvents[index + 1], {
          context, property, existingKeys, recordedTerm, hotTubTimeAdditions, issuedChecklist,
        });
      } catch (error) {
        // One unschedulable booking (e.g. a same-day turnover that leaves no
        // cleaning window) must not stop every other booking on this feed.
        issues.push({ event: this._eventLabel(event), error: errorText(error) });
        return [];
      }
    });

    const existing = sortedEvents.filter(e => existingKeys.has(getEventCompositeUid(e))).length;
    let totalCreated = 0;

    for (let i = 0; i < allJobsToInsert.length; i += BATCH_SIZE) {
      const batch = allJobsToInsert.slice(i, i + BATCH_SIZE);
      console.log(`Processing batch ${Math.floor(i / BATCH_SIZE) + 1}...`);
      totalCreated += await this._insertBatch(batch, property, issues);
    }

    return {
      message: issues.length
        ? `Created ${totalCreated} jobs; retained ${existing} existing jobs unchanged; ${issues.length} booking(s) need review.`
        : `Created ${totalCreated} jobs; retained ${existing} existing jobs unchanged.`,
      totalSynced: totalCreated + existing,
      totalCreated,
      totalExisting: existing,
      totalFailed: issues.length,
      issues,
    };
  }

  private _eventLabel(event: VEvent): string {
    try {
      return getEventCompositeUid(event);
    } catch {
      return String(event.uid ?? "unknown event");
    }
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
    event: VEvent,
    nextEvent: VEvent | undefined,
    {
      context, property, existingKeys, recordedTerm, hotTubTimeAdditions, issuedChecklist,
    }: {
      context: { subscriptionId: string; propertyId: string; subscriptionStartDate: Date };
      property: PropertyDetails;
      existingKeys: Set<string | null>;
      recordedTerm: Awaited<ReturnType<typeof readSubscriptionTerm>>;
      hotTubTimeAdditions: Awaited<ReturnType<typeof loadHotTubTimeAdditions>>;
      issuedChecklist: Awaited<ReturnType<typeof issuePropertyChecklist>>;
    },
  ): NewJob[] {
    if (existingKeys.has(getEventCompositeUid(event))) return [];
    const { start: jobStartTime, deadline: jobDeadline } = rentalSchedule(
      event,
      nextEvent,
      property
    );
    if (recordedTerm && !withinRecordedTerm(recordedTerm, jobStartTime)) return [];

    // Calculate details (hours, team size, deep clean status, expected loads)
    const jobDetails = this._calculateJobDetails(
      property,
      jobStartTime,
      context.subscriptionStartDate,
      hotTubTimeAdditions,
    );

    // "Deduplicate jobs using (UID + end_date)"
    const compositeUid = getEventCompositeUid(event);

    return [{
      subscriptionId: context.subscriptionId,
      propertyId: context.propertyId,
      checkInTime: jobStartTime,
      checkOutTime: jobDeadline,
      calendarEventUid: compositeUid,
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

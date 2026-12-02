import type { VEvent } from "node-ical";
import { formatInTimeZone } from "date-fns-tz";
import { isCancelledEvent } from "@/lib/services/iCal/event-status";
import { calendarDay, EXECUTION_ZONE, rentalCleanDay, rentalSchedule } from "@/lib/jobs/execution-policy";
import { ruleFor, type BlockHandling, type FeedSource } from "./source-rules";

/**
 * Phase 3B M2 (PRD §8.4.1-8.4.2). A feed event reduced to what scheduling needs:
 * identity, dates and classification. Guest text (SUMMARY/DESCRIPTION) is read once
 * to classify and then dropped; it is never stored (IC-32).
 */
export type Classification = "reservation" | "block" | "cancelled" | "unknown";
export type CalEvent = {
  /** Reservation identity within a property: raw UID, plus `#<RECURRENCE-ID>` when present. */
  key: string;
  uid: string;
  recurrenceId: string;
  start: Date;
  end: Date;
  datetype: "date" | "date-time";
  classification: Classification;
  sequence: number;
};

/** Snapshot row shape (0078 `calendar_feed_events`). */
export type CalEventRow = {
  rawUid: string; recurrenceId: string; dateType: "date" | "date-time";
  startAt: Date; endAt: Date; startDay: string | null; endDay: string | null;
  classification: Classification; sequence: number;
};

export const eventKey = (uid: string, recurrenceId: string) => (recurrenceId ? `${uid}#${recurrenceId}` : uid);

/**
 * jobs.calendar_event_uid for new calendar jobs: `${key}~${propertyId}_${anchorISO}`.
 * The column is globally unique (legacy dedupe), so the unit id keeps the same
 * reservation UID on two units' feeds as two jobs (IC-16). Older rows are
 * `${uid}_${anchorISO}`. Identity is read with `rawKeyFromComposite` (mirrors 0078 SQL).
 */
export const compositeUid = (key: string, anchor: Date, propertyId: string) => `${key}~${propertyId}_${anchor.toISOString()}`;
export const rawKeyFromComposite = (uid: string) => uid.replace(/(~[0-9a-f-]{36})?_[^_]*$/, "");

const text = (value: unknown): string =>
  typeof value === "string" ? value
    : value && typeof value === "object" && typeof (value as { val?: unknown }).val === "string" ? (value as { val: string }).val : "";

export function classifyEvent(event: VEvent, source: FeedSource): Classification {
  if (isCancelledEvent(event)) return "cancelled";
  const rule = ruleFor(source);
  // Booking.com, channel managers and unknown feeds: every event is a stay (B-D9).
  if (!rule || (!rule.reservation.length && !rule.block.length)) return "reservation";
  const summary = text((event as { summary?: unknown }).summary).trim();
  if (rule.block.some((p) => p.test(summary))) return "block";
  if (rule.reservation.some((p) => p.test(summary))) return "reservation";
  return "unknown";
}

/** Whether an event of this class creates a clean under the feed's block handling. */
export const createsClean = (c: Classification, handling: BlockHandling) =>
  c === "reservation" || c === "unknown" || (c === "block" && handling === "create_all");

function sequenceOf(event: VEvent): number {
  const n = Number((event as { sequence?: unknown }).sequence ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normalizes parsed events. Per-event isolation (N-B5): an event without a UID or
 * valid dates becomes an issue, not a failed feed. Duplicates of one identity keep
 * the highest SEQUENCE, then the latest DTSTAMP (RFC 5545).
 */
export function normalizeEvents(events: readonly VEvent[], source: FeedSource): { events: CalEvent[]; issues: { event: string; error: string }[] } {
  const issues: { event: string; error: string }[] = [];
  const best = new Map<string, { e: CalEvent; stamp: number }>();
  for (const raw of events) {
    const uid = typeof raw.uid === "string" ? raw.uid.trim() : "";
    try {
      if (!uid) throw Error("Event has no UID");
      if (!(raw.start instanceof Date) || !(raw.end instanceof Date) || Number.isNaN(+raw.start) || Number.isNaN(+raw.end)) throw Error("Event has invalid dates");
      if (+raw.end < +raw.start) throw Error("Event ends before it starts");
      const rid = (raw as { recurrenceid?: unknown }).recurrenceid;
      const recurrenceId = rid instanceof Date && !Number.isNaN(+rid) ? rid.toISOString() : "";
      const e: CalEvent = {
        key: eventKey(uid, recurrenceId), uid, recurrenceId, start: raw.start, end: raw.end,
        datetype: raw.datetype === "date" ? "date" : "date-time",
        classification: classifyEvent(raw, source), sequence: sequenceOf(raw),
      };
      const stampRaw = (raw as { dtstamp?: unknown }).dtstamp;
      const stamp = stampRaw instanceof Date ? +stampRaw : 0;
      const prior = best.get(e.key);
      if (!prior || e.sequence > prior.e.sequence || (e.sequence === prior.e.sequence && stamp > prior.stamp)) best.set(e.key, { e, stamp });
    } catch (error) {
      issues.push({ event: uid || "event without UID", error: error instanceof Error ? error.message : "Invalid event" });
    }
  }
  return { events: [...best.values()].map((b) => b.e).sort((a, b) => +a.start - +b.start || a.key.localeCompare(b.key)), issues };
}

/** node-ical builds VALUE=DATE values at process-local midnight with `dateOnly`; rebuild them the same way. */
function dateOnly(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d) as Date & { dateOnly?: boolean };
  date.dateOnly = true;
  return date;
}

export function toRow(e: CalEvent): CalEventRow {
  return {
    rawUid: e.uid, recurrenceId: e.recurrenceId, dateType: e.datetype, startAt: e.start, endAt: e.end,
    startDay: e.datetype === "date" ? calendarDay(e.start) : null, endDay: e.datetype === "date" ? calendarDay(e.end) : null,
    classification: e.classification, sequence: e.sequence,
  };
}

export function fromRow(r: CalEventRow): CalEvent {
  const all = r.dateType === "date";
  return {
    key: eventKey(r.rawUid, r.recurrenceId), uid: r.rawUid, recurrenceId: r.recurrenceId,
    start: all ? dateOnly(r.startDay!) : new Date(r.startAt), end: all ? dateOnly(r.endDay!) : new Date(r.endAt),
    datetype: r.dateType, classification: r.classification, sequence: r.sequence,
  };
}

/** Eastern day a stay begins (the guest's arrival), for next-arrival comparisons. */
export const arrivalDay = (e: Pick<CalEvent, "start" | "datetype">) =>
  e.datetype === "date" ? calendarDay(e.start) : formatInTimeZone(e.start, EXECUTION_ZONE, "yyyy-MM-dd");

export type PlannedEvent = CalEvent & { next: CalEvent | undefined; cleanDay: string; nextArrivalDay: string | null };

/**
 * FR 8.4.8: the next arrival comes from the full list of live events (reservations,
 * blocks, unknown), so a clean before an owner stay still ends before it begins.
 * Cancelled events are not stays and never shorten a window.
 */
export function planEvents(events: readonly CalEvent[]): PlannedEvent[] {
  const live = events.filter((e) => e.classification !== "cancelled").sort((a, b) => +a.start - +b.start || a.key.localeCompare(b.key));
  return live.map((e, i) => ({ ...e, next: live[i + 1], cleanDay: rentalCleanDay(e), nextArrivalDay: live[i + 1] ? arrivalDay(live[i + 1]) : null }));
}

export type Schedule = { start: Date; deadline: Date };
type Clock = { defaultCheckOutTime?: string | null; defaultCheckInTime?: string | null };

/** `rentalSchedule`, or null when the window needs manual review. */
export function scheduleOf(e: PlannedEvent, property: Clock): Schedule | null {
  try { return rentalSchedule(e, e.next, property); } catch { return null; }
}

export const sameSchedule = (a: Schedule | null, b: Schedule | null) =>
  !!a && !!b && +a.start === +b.start && +a.deadline === +b.deadline;

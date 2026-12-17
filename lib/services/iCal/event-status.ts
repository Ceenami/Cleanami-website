import type { VEvent } from "node-ical";

/**
 * RFC 5545 §3.8.1.11: `STATUS:CANCELLED` marks an event that is no longer
 * happening, even though the feed still lists it. node-ical passes the value
 * through as written (any case, or `{ params, val }` when parameters are
 * present), so normalise it here.
 *
 * This is the only exclusion applied to every feed. Title-based "block"
 * detection is deliberately NOT done here: Booking.com exports real paid
 * reservations as "CLOSED - Not available", and channels re-export each other's
 * bookings as "Blocked"/"Not available", so a global title filter would drop
 * real turnovers. That needs a per-feed rule an admin opts into.
 */
export function isCancelledEvent(event: VEvent): boolean {
  const raw: unknown = (event as { status?: unknown }).status;
  const value =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && typeof (raw as { val?: unknown }).val === "string"
        ? (raw as { val: string }).val
        : "";
  return value.trim().toUpperCase() === "CANCELLED";
}

/** Events that still describe a stay. Cancelled events are dropped. */
export function activeEvents(events: VEvent[]): { active: VEvent[]; cancelled: number } {
  const active = events.filter((event) => !isCancelledEvent(event));
  return { active, cancelled: events.length - active.length };
}

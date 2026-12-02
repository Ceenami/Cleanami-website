/**
 * Phase 3B M2, PRD §8.4.7 (N-B5, D01.4c): when a fetched feed looks broken, the run
 * is a Sync Error and nothing is cancelled. Fetch/parse failures never reach here
 * (`fetchCalendarEvents` returns `ok: false`).
 */
export const VANISH_MIN_JOBS = 3;
export const VANISH_RATIO = 0.5;
/** Alert the admin after this many failed runs in a row, or this long failing. */
export const ALERT_AFTER_FAILURES = 3;
export const ALERT_AFTER_MS = 6 * 3600_000;

export type FeedHealth = { ok: true } | { ok: false; error: string };

export function assessFeedHealth(input: {
  /** Every parsed VEVENT, cancelled ones included. */
  rawEventCount: number;
  /** Reservation keys of future, not-started, live jobs on the unit. */
  futureJobKeys: readonly string[];
  /** Keys of every event still listed (any class except cancelled). */
  presentKeys: ReadonlySet<string>;
  /** Keys the feed explicitly marks STATUS:CANCELLED: a real signal, not a glitch. */
  cancelledKeys: ReadonlySet<string>;
}): FeedHealth {
  const jobs = input.futureJobKeys.length;
  if (input.rawEventCount === 0 && jobs > 0)
    return { ok: false, error: `Calendar returned no events while ${jobs} upcoming clean${jobs === 1 ? "" : "s"} exist` };
  const vanished = input.futureJobKeys.filter((k) => !input.presentKeys.has(k) && !input.cancelledKeys.has(k)).length;
  if (vanished >= VANISH_MIN_JOBS && vanished / jobs >= VANISH_RATIO)
    return { ok: false, error: `${vanished} of ${jobs} upcoming bookings disappeared from the calendar at once` };
  return { ok: true };
}

/** Whether a failing feed has now earned its (single) admin alert. */
export function failureNeedsAlert(feed: { consecutiveFailures: number; failingSince: Date | null; failureAlertedAt: Date | null }, now: Date): boolean {
  if (feed.failureAlertedAt) return false;
  return feed.consecutiveFailures >= ALERT_AFTER_FAILURES || (!!feed.failingSince && +now - +feed.failingSince >= ALERT_AFTER_MS);
}

import "server-only";
import * as webcal from "node-ical";
import type { VEvent } from "node-ical";

/** One slow host must not stall the whole cron run. */
export const CALENDAR_FETCH_TIMEOUT_MS = 15_000;
/** Real booking feeds are tens of KB; anything this large is not a calendar. */
export const CALENDAR_MAX_BYTES = 5 * 1024 * 1024;

export type CalendarFetchResult =
  | { ok: true; events: VEvent[] }
  | { ok: false; error: string };

async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fetches and parses a booking feed. Every failure (timeout, HTTP error,
 * oversize body, unparseable body) comes back as `{ ok: false }` with a reason,
 * so callers never treat an error page or a truncated read as "no bookings".
 */
export async function fetchCalendarEvents(url: string, options: { timeoutMs?: number } = {}): Promise<CalendarFetchResult> {
  const timeoutMs = options.timeoutMs ?? CALENDAR_FETCH_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      headers: { Accept: "text/calendar, text/plain;q=0.9, */*;q=0.1" },
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      error: timedOut
        ? `Calendar feed did not respond within ${timeoutMs / 1000}s`
        : `Calendar feed could not be reached: ${error instanceof Error ? error.message : "unknown error"}`,
    };
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, error: `Calendar feed returned HTTP ${res.status}` };
  }

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > CALENDAR_MAX_BYTES) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, error: "Calendar feed is too large" };
  }

  let text: string | null;
  try {
    text = await readCapped(res, CALENDAR_MAX_BYTES);
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      error: timedOut
        ? `Calendar feed did not finish within ${timeoutMs / 1000}s`
        : "Calendar feed download was interrupted",
    };
  }
  if (text === null) return { ok: false, error: "Calendar feed is too large" };

  // An HTML login/error page served with 200 parses to zero events. Refuse it
  // rather than letting it look like an empty calendar.
  if (!/BEGIN:VCALENDAR/i.test(text)) {
    return { ok: false, error: "Calendar feed did not return iCalendar data" };
  }

  try {
    const parsed = await webcal.async.parseICS(text);
    return {
      ok: true,
      events: Object.values(parsed).filter((e) => e?.type === "VEVENT") as VEvent[],
    };
  } catch (error) {
    return {
      ok: false,
      error: `Calendar feed could not be parsed: ${error instanceof Error ? error.message : "unknown error"}`,
    };
  }
}

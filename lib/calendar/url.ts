import { SOURCE_RULES, type FeedSource } from "./source-rules";

/**
 * Comparison form of a calendar URL (IC-15 duplicate check). Mirrors the 0078
 * backfill SQL exactly: trim, drop the fragment, lowercase, drop the scheme
 * (http/https/webcal), drop trailing slashes. The stored `url` keeps the original.
 */
export function normalizeCalendarUrl(url: string): string {
  return url.trim().replace(/#.*$/, "").toLowerCase().replace(/^(https?|webcal):\/\//, "").replace(/\/+$/, "");
}

export function calendarHost(url: string): string | null {
  try {
    return new URL(url.trim().replace(/^webcal:\/\//i, "https://")).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Source from the feed URL host, then from event UID domains; `unknown` otherwise. */
export function detectFeedSource(url: string, uids: readonly string[] = []): FeedSource {
  const host = calendarHost(url);
  if (host) for (const rule of SOURCE_RULES) if (rule.hosts.some((h) => h.test(host))) return rule.source;
  for (const rule of SOURCE_RULES)
    if (rule.uidDomains.length && uids.length && uids.every((uid) => rule.uidDomains.some((d) => d.test(uid)))) return rule.source;
  return "unknown";
}

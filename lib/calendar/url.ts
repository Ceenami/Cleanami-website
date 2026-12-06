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

/**
 * The server fetches calendar URLs, so only public https hosts are accepted: no IP
 * literals, localhost or single-label/internal names (SSRF), no credentials in the
 * URL. `webcal://` is read as https. Returns the URL to fetch, or null.
 * Shared by feed attach/replace and the CSV unit import (FR-A3.6).
 */
export function publicCalendarUrl(url: string): string | null {
  const value = url.trim().replace(/^webcal:\/\//i, "https://");
  let host = "";
  try { const u = new URL(value); if (u.protocol === "https:" && !u.username && !u.password) host = u.hostname.toLowerCase(); } catch { /* invalid */ }
  const internal = !host || !host.includes(".") || /^\[|^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    || /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host);
  return internal || value.length > 2000 ? null : value;
}

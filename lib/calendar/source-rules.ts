/**
 * Phase 3B M2, PRD §8.4.2 / B-D9. Feed sources and their SUMMARY patterns, kept as
 * data rather than branches. Only `airbnb` and `vrbo` may skip blocks: every other
 * source (and any listing marked multi-platform) creates a job for every event,
 * because their blocks cannot be told apart from real bookings.
 *
 * Evidence (O-7): production has Vrbo only; on 1 Dec its 101 events were
 * `Reserved - <guest>` (96) and exactly `Blocked` (5). Airbnb's `Reserved` /
 * `Airbnb (Not available)` come from vendor documentation, not a production sample.
 * An event matching neither pattern is `unknown` and still gets a clean: a missed
 * turnover is worse than an extra one the admin can cancel.
 */
export type FeedSource = "airbnb" | "vrbo" | "booking" | "channel_manager" | "unknown";
export type BlockHandling = "skip_identified" | "create_all";

type SourceRule = {
  source: Exclude<FeedSource, "unknown">;
  hosts: RegExp[];
  uidDomains: RegExp[];
  reservation: RegExp[];
  block: RegExp[];
};

export const SOURCE_RULES: readonly SourceRule[] = [
  { source: "airbnb", hosts: [/(^|\.)airbnb\.[a-z.]+$/], uidDomains: [/@airbnb\.com$/i],
    reservation: [/^reserved\b/i], block: [/not available/i] },
  { source: "vrbo", hosts: [/(^|\.)(vrbo|homeaway|abritel|fewo-direkt|stayz|bookabach)\.[a-z.]+$/], uidDomains: [/@(vrbo|homeaway)\.com$/i],
    reservation: [/^reserved\b/i], block: [/^blocked$/i] },
  { source: "booking", hosts: [/(^|\.)booking\.com$/], uidDomains: [/@booking\.com$/i], reservation: [], block: [] },
  { source: "channel_manager", hosts: [
      /(^|\.)(guesty|hostaway|lodgify|ownerrez|hospitable|smoobu|beds24|tokeet|avantio|escapia|streamlinevrs|trackhs|hostfully|uplisting|rentalsunited|cloudbeds|ciirus|liverez|guestsmiles|yourporter|igms|hostify|kigo|barefoot)\.[a-z.]+$/,
    ], uidDomains: [], reservation: [], block: [] },
];

/** Sources whose blocks are identifiable, so `skip_identified` is allowed (DB CHECK). */
export const IDENTIFIED_SOURCES: readonly FeedSource[] = ["airbnb", "vrbo"];

export const defaultBlockHandling = (source: FeedSource): BlockHandling =>
  IDENTIFIED_SOURCES.includes(source) ? "skip_identified" : "create_all";

/** B-D9: a multi-platform listing always creates a job for every event. */
export const effectiveBlockHandling = (feed: { blockHandling: BlockHandling }, multiPlatformListing: boolean): BlockHandling =>
  multiPlatformListing ? "create_all" : feed.blockHandling;

export function ruleFor(source: FeedSource): SourceRule | undefined {
  return SOURCE_RULES.find((r) => r.source === source);
}

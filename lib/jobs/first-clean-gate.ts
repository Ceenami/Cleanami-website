import { rentalCleanDay } from "./execution-policy";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Earliest Eastern day calendar sync may create a clean for (HOSTED-004).
 *
 * The gate is on the clean (checkout) day, not on guest arrival:
 * - never before the sync day, so no past-dated job is created;
 * - never before the subscription's start date (the chosen start for older
 *   subscriptions, with no extra 7 days);
 * - never before the paid setup period ends (`serviceNotBefore`), whenever the
 *   prepayment recorded one.
 * Recorded terms are still checked per job by `withinRecordedTerm`.
 */
export function firstCleanFloor(input: {
  today: string;
  subscriptionStartDate: string;
  serviceNotBefore?: string | null;
}): string {
  const days = [input.today, input.subscriptionStartDate, input.serviceNotBefore ?? input.today];
  if (days.some((day) => !DAY.test(day))) throw Error("First-clean gate needs YYYY-MM-DD dates");
  return days.reduce((latest, day) => (day > latest ? day : latest));
}

/** Keeps the order of `events`; drops stays whose clean day is before `floor`. */
export function gateEventsByCleanDay<E extends { end: Date; datetype?: string }>(
  events: readonly E[],
  floor: string,
): E[] {
  return events.filter((event) => rentalCleanDay(event) >= floor);
}

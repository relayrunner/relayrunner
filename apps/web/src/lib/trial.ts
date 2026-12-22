// How a free trial of a plan reads, on the Plan page and the bar over the others.
import { shortDate, startOfDay } from "./time-zone.ts";

export const trialTitle = (plan: string) => `Free trial of ${plan}`;

/** "Ends Jan 5 (14 days left)", or "Ends today". */
export function trialEnd(endsAt: string, now = Date.now()) {
  const end = Date.parse(endsAt);
  // Whole days on the calendar, rounded since a day can be 23 or 25 hours long.
  const days = Math.round((startOfDay(end) - startOfDay(now)) / 86_400_000);
  if (days <= 0) return "Ends today";
  return `Ends ${shortDate(end)} (${days} ${days === 1 ? "day" : "days"} left)`;
}

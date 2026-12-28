import { type AccountUsage, billsPastQuota } from "@relayrunner/api-types";
import { shortDate, utcShortDate } from "./time-zone";
import { count, exact } from "./utils";

// Apart from actions-usage.ts, which every page's first load includes: only the minutes card says this.

// A cycle younger than this has too little usage to date anything from.
const PACE_AFTER_MS = 3 * 86_400_000;

/**
 * When `used` reaches `quota` at the cycle's average pace, in epoch ms. Null when the minutes last
 * until the reset or are already used up, and in the first few days of a cycle. `known` is a
 * date already projected for this quota (GitHub's), used instead of the average.
 */
export function runsOutAt(
  used: number,
  quota: number,
  cycleStart: string,
  resetsAt: string | null,
  now: number,
  known?: string | null,
) {
  const start = Date.parse(cycleStart);
  if (now - start < PACE_AFTER_MS || used >= quota) return null;
  if (known !== undefined) return known === null ? null : Date.parse(known);
  if (used <= 0 || resetsAt === null) return null;
  const at = start + ((now - start) * quota) / used;
  return at < Date.parse(resetsAt) ? at : null;
}

/**
 * Where the cycle is headed at the recent pace: when the included minutes run out, or how many will
 * go unused by the reset. Null without a projection.
 */
export function paceText(usage: AccountUsage) {
  const projection = usage.projection;
  const quota = usage.quotaMinutes;
  if (!projection || quota === null) return null;
  const { projectedMinutes: projected, runsOutAt } = projection;
  const reset = utcShortDate(projection.resetsAt);
  switch (projection.outlook) {
    case "runs_out":
      // A trial has no billing to fall back on unless the enterprise sets it up.
      if (!billsPastQuota(usage))
        return `At this pace, the trial's included minutes run out around ${shortDate(Date.parse(runsOutAt!))}, before the ${reset} reset.`;
      return `At this pace, included minutes run out around ${shortDate(Date.parse(runsOutAt!))}. GitHub bills jobs after that, until the ${reset} reset.`;
    case "over":
      if (!billsPastQuota(usage))
        return "The trial's included minutes are used up, so GitHub may refuse jobs until they reset or you buy the plan.";
      return `At this pace, about ${exact(Math.round(projected - quota))} more billed min by the ${reset} reset.`;
    case "surplus":
      return `At this pace, about ${count(quota - projected)} of ${count(quota)} min go unused by the ${reset} reset.`;
    case "on_track":
      return `At this pace, about ${count(projected)} of ${count(quota)} min used by the ${reset} reset.`;
  }
}

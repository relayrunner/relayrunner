import { type AccountUsage, billsPastQuota } from "@relayrunner/api-types";
import { shortDate, utcShortDate } from "./time-zone";
import { count, exact } from "./utils";

// Apart from actions-usage.ts, which every page's first load includes: only the minutes card says this.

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

// The Router's outcomes for the dev preview (lib/sample/answers.ts), like GET
// /api/workspaces/:id/route-outcomes.
import { DAY_MS } from "../job-times";
import type { FlowRoute } from "../router-flow";
import { startOfDay } from "../time-zone";
import { OUTCOME_DAYS, type OutcomeCounts, type RouteOutcomes } from "../route-outcomes.ts";
import { sampleLanes, spread, sum, tally } from "./ledger.ts";
import { sampleUnroutable } from "./unroutable.ts";

// How busy each of the week's days was, and how many more of its jobs moved on or waited: one day
// the machines filled up.
const DAYS = [
  { jobs: 1, moved: 0.7 },
  { jobs: 1.05, moved: 0.8 },
  { jobs: 0.3, moved: 0.3 },
  { jobs: 0.25, moved: 0.2 },
  { jobs: 1.2, moved: 2.4 },
  { jobs: 1.1, moved: 0.9 },
  { jobs: 0.7, moved: 0.6 },
];

/** Dev preview: a week of the sample's jobs (ledger.ts), with a busy day. */
export function sampleRouteOutcomes(now = Date.now()): RouteOutcomes {
  const from = startOfDay(now, 1 - OUTCOME_DAYS);
  const lanes = sampleLanes(OUTCOME_DAYS);
  const routed = (...routes: FlowRoute[]) =>
    tally(lanes.filter((lane) => routes.includes(lane.route))).runs;
  const busy = DAYS.map((day) => day.jobs * day.moved);
  const first = spread(
    routed("first"),
    DAYS.map((day) => day.jobs),
  );
  const movedOn = spread(routed("machines", "limit"), busy);
  const waited = spread(routed("waited"), busy);
  const nowhere = sampleUnroutable(now).reasons.filter(({ kind }) => kind === "routing");
  const failed = spread(
    sum(nowhere, ({ count }) => count),
    busy,
  );
  const days = DAYS.map((_, i) => [first[i]!, movedOn[i]!, waited[i]!, failed[i]!] as const);
  const buckets = days.map(([first, movedOn, waited, failed], i) => ({
    start: from + i * DAY_MS,
    first,
    movedOn,
    waited,
    failed,
  }));
  const counts: OutcomeCounts = { first: 0, movedOn: 0, waited: 0, failed: 0 };
  for (const day of buckets)
    for (const key of Object.keys(counts) as (keyof OutcomeCounts)[]) counts[key] += day[key];
  return {
    from,
    to: now,
    bucketMs: DAY_MS,
    runs: counts.first + counts.movedOn + counts.waited + counts.failed,
    ...counts,
    reasons: [
      { reason: "machines", count: routed("machines") },
      { reason: "limit", count: routed("limit") },
    ],
    buckets,
  };
}

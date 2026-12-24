// The Router page's routing outcomes: of the runs the Router picked a runner for in a window, how
// many took the first step that fit them, how many moved further down the order because a step
// that fits them couldn't take the run then (a busy machine, a spending limit, a runner type that
// stopped picking up jobs), how many queued for a machine, and how many found nowhere to go.
//
// Each route_decision row is one pick, which routes one job, so the counts are routed jobs (a run
// with several relay jobs counts each).
//
// Database cost: a few route_decision_hour rows for each hour of the window, and the decisions of the
// last hour or two (route-decision-read.ts).
import type { MoveReason } from "@relayrunner/activity";
import type { Db } from "../db/index.ts";
import { readDecisions } from "./route-decision-read.ts";
import { type Buckets, bucketStarts, chartBuckets, type Window } from "./report-window.ts";
import type { OutcomeBucket, OutcomeCounts, RouteOutcomes } from "@relayrunner/api-types";

const empty = (): OutcomeCounts => ({ first: 0, movedOn: 0, waited: 0, failed: 0 });

/** The workspace's routing outcomes in `window`, a bar each of `buckets`. */
export async function routeOutcomes(
  db: Db,
  workspaceId: string,
  window: Window,
  buckets: Buckets = chartBuckets(window),
): Promise<RouteOutcomes> {
  const { bucketMs } = buckets;
  const bars: OutcomeBucket[] = bucketStarts(window, buckets).map((start) => ({
    start,
    ...empty(),
  }));
  const totals = empty();
  const reasons = new Map<MoveReason, number>();
  for (const { bucket, outcome, reason, jobs } of await readDecisions(
    db,
    window,
    buckets,
    workspaceId,
  )) {
    bars[Math.min(bars.length - 1, Math.max(0, bucket))]![outcome] += jobs;
    totals[outcome] += jobs;
    if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + jobs);
  }

  return {
    from: window.from,
    to: window.to,
    bucketMs,
    runs: totals.first + totals.movedOn + totals.waited + totals.failed,
    ...totals,
    reasons: [...reasons]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count),
    buckets: bars,
  };
}

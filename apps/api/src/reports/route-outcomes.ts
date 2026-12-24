// The Router page's routing outcomes: of the runs the Router picked a runner for in a window, how
// many took the first step that fit them, how many moved further down the order because a step
// that fits them couldn't take the run then (a busy machine, a spending limit, a runner type that
// stopped picking up jobs), how many queued for a machine, and how many found nowhere to go.
//
// Each route_decision row is one pick, which routes one job, so the counts are routed jobs (a run
// with several relay jobs counts each).
//
// Database cost: a count per day from route_decision_workspace_idx alone, then a range of that index
// (the workspace, created in the window), grouped so repeated walks come back once. A busy workspace's
// window is read a day at a time, and days read before are kept (day-reads.ts).
import { MOVE_REASONS, type MoveReason, type SkipReason } from "@relayrunner/activity";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { DAY_MS } from "../time.ts";
import { type DayCount, readDays } from "./day-reads.ts";
import { type Buckets, bucketStarts, chartBuckets, type Window } from "./report-window.ts";
import type { OutcomeBucket, OutcomeCounts, RouteOutcomes } from "@relayrunner/api-types";

const table = schema.routeDecision;

interface Row {
  /** When the day (or shorter bar) these runs fell in started, in epoch ms. */
  start: number;
  failed: number;
  waited: number;
  skipped: string;
  runs: number;
}

const empty = (): OutcomeCounts => ({ first: 0, movedOn: 0, waited: 0, failed: 0 });

/** The first skip that moved a run on, or null when every skip was down to how the job is set up. */
export function moveReason(skipped: { reason: string }[]): MoveReason | null {
  for (const step of skipped) {
    const reason = MOVE_REASONS[step.reason as SkipReason];
    if (reason) return reason;
  }
  return null;
}

/** The workspace's routing outcomes in `window`, a bar each of `buckets`. */
export async function routeOutcomes(
  db: Db,
  workspaceId: string,
  window: Window,
  buckets: Buckets = chartBuckets(window),
): Promise<RouteOutcomes> {
  const { bucketMs, origin } = buckets;
  const inWindow = ({ from, to }: Window) => sql`${table.workspaceId} = ${workspaceId}
    and ${table.createdAt} >= ${from} and ${table.createdAt} < ${to}`;
  const counts = await db.all<DayCount>(sql`
    select cast((${table.createdAt} - ${origin}) / ${DAY_MS} as integer) as day, count(*) as rows
    from ${table} where ${inWindow(window)} group by 1`);
  // Rows say when their day started, not which bar they're in, so a day kept from one window fits
  // the next, where it's another bar.
  const step = Math.min(bucketMs, DAY_MS);
  const days = await readDays(
    ["route-outcomes", workspaceId, step],
    window,
    origin,
    counts,
    (part) =>
      db.all<Row>(sql`
        select ${table.createdAt} - (${table.createdAt} - ${origin}) % ${step} as start,
          ${table.step} is null as failed, ${table.waitedAt} is not null as waited,
          ${table.skipped} as skipped, count(*) as runs
        from ${table} where ${inWindow(part)} group by 1, 2, 3, 4`),
  );

  const bars: OutcomeBucket[] = bucketStarts(window, buckets).map((start) => ({
    start,
    ...empty(),
  }));
  const totals = empty();
  const reasons = new Map<MoveReason, number>();
  for (const row of days.flat()) {
    const runs = Number(row.runs);
    const bucket = Math.floor((Number(row.start) - origin) / bucketMs);
    const bar = bars[Math.min(bars.length - 1, Math.max(0, bucket))]!;
    let outcome: keyof OutcomeCounts = "first";
    if (Number(row.failed)) outcome = "failed";
    else if (Number(row.waited)) outcome = "waited";
    else {
      const reason = moveReason(JSON.parse(row.skipped) as { reason: string }[]);
      if (reason) {
        outcome = "movedOn";
        reasons.set(reason, (reasons.get(reason) ?? 0) + runs);
      }
    }
    bar[outcome] += runs;
    totals[outcome] += runs;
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

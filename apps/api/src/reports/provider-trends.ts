// A provider page's charts over time: for each of its busiest runner types, a bar at a time (a day,
// or a week past a month), how long jobs waited for a runner and ran at P50 to P99, and how many
// the runner gave up on before a step ran.
//
// Database cost: job_rollup_hour's rows in the window, like the rest of the page. Percentiles come
// from their histograms, within about 5%, and an hour goes in the bar it starts in.
import type { Db } from "../db/index.ts";
import { addHistogram, type Histogram } from "../ingest/job-histogram.ts";
import { barReader, percentileMs, providerRows } from "./provider-report.ts";
import { type Buckets, bucketStarts, type Window } from "./report-window.ts";
import {
  type Environment,
  type Percentiles,
  PERCENTILES,
  type ProviderTrends,
} from "@relayrunner/api-types";

/** Lines past this many runner types would be a tangle; the rest are left out. */
export const TREND_RUNNERS = 6;
/** Fewer values than this in a bar give no percentiles, so one slow job isn't a spike. */
export const MIN_VALUES = 3;

export function percentilesOf(histogram: Histogram): Percentiles {
  if (Object.values(histogram).reduce((sum, jobs) => sum + jobs, 0) < MIN_VALUES) return null;
  return Object.fromEntries(
    PERCENTILES.map((p) => [`p${p}`, percentileMs(histogram, p / 100)!]),
  ) as Percentiles;
}

/** `provider`'s runner types over `window`, a point each of `buckets`. */
export async function providerTrends(
  db: Db,
  workspaceId: string,
  provider: string,
  window: Window,
  buckets: Buckets,
): Promise<ProviderTrends> {
  const starts = bucketStarts(window, buckets);
  const barOf = barReader(starts.length, buckets);
  const groups = new Map<
    string,
    {
      env: Environment;
      jobs: number;
      bars: { jobs: number; failed: number; waits: Histogram; runs: Histogram }[];
    }
  >();
  for (const row of await providerRows(db, workspaceId, window)) {
    const { env } = row.ranOn;
    if (row.ranOn.provider !== provider) continue;
    const group = groups.get(env.key) ?? {
      env,
      jobs: 0,
      bars: starts.map(() => ({ jobs: 0, failed: 0, waits: {}, runs: {} })),
    };
    const bar = group.bars[barOf(row.at)]!;
    group.jobs += row.jobs;
    bar.jobs += row.jobs;
    bar.failed += row.runnerFailures;
    addHistogram(bar.waits, row.waitHist);
    addHistogram(bar.runs, row.okRunHist);
    groups.set(env.key, group);
  }

  const runners = [...groups.values()]
    .sort(
      (a, b) =>
        b.jobs - a.jobs ||
        a.env.label.localeCompare(b.env.label) ||
        a.env.key.localeCompare(b.env.key),
    )
    .slice(0, TREND_RUNNERS)
    .map(({ env, jobs, bars }) => ({
      ...env,
      jobs,
      points: bars.map((bar, i) => ({
        start: starts[i]!,
        jobs: bar.jobs,
        runnerFailures: bar.failed,
        wait: percentilesOf(bar.waits),
        run: percentilesOf(bar.runs),
      })),
    }));
  return { bucketMs: buckets.bucketMs, runners };
}

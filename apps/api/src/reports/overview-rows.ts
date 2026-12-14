/**
 * The signal_day rows the Overview page reads beyond the Signals page's own (src/reports/signals.ts
 * writes them in the same hourly rollup): `by-runner`, every counted job's time and cost per day by
 * who ran it (a provider id, `github`, `machine`, `self-hosted`...), and `run-time`, counted jobs
 * per day by how long they ran, in RUN_TIME_BUCKETS, so p50 and p95 come from a few rows a day
 * instead of every job.
 */
import { type SQL, sql } from "drizzle-orm";

export const BY_RUNNER = "by-runner";
export const RUN_TIME = "run-time";

/** Each bucket's upper bound in seconds; jobs at or past the last go in the `inf` bucket. */
export const RUN_TIME_BUCKETS = [
  15, 30, 45, 60, 90, 120, 180, 240, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400,
] as const;
export const OVER_LAST_BUCKET = "inf";

/** A bucket's subject for a run time in ms, as runTimeBucketSql works it out. */
export function runTimeBucket(ms: number) {
  const upper = RUN_TIME_BUCKETS.find((seconds) => ms < seconds * 1000);
  return upper === undefined ? OVER_LAST_BUCKET : String(upper);
}

/** The bucket subject of a job whose run time in ms is `duration`. */
export function runTimeBucketSql(duration: SQL) {
  const cases = RUN_TIME_BUCKETS.map(
    (seconds) => sql`when ${duration} < ${seconds * 1000} then '${sql.raw(String(seconds))}'`,
  );
  return sql`(case ${sql.join(cases, sql` `)} else '${sql.raw(OVER_LAST_BUCKET)}' end)`;
}

/** A day's run-time buckets: jobs and their summed run time per bucket subject. */
export type RunTimeBuckets = Map<string, { jobs: number; runMs: number }>;

/**
 * The run time `q` of the jobs (0.5 for p50), read from their buckets: the bucket it falls in,
 * then a straight line across that bucket. Past the last bound, the bucket's average. Null with
 * no jobs.
 */
export function bucketQuantile(buckets: RunTimeBuckets, q: number): number | null {
  const total = [...buckets.values()].reduce((sum, b) => sum + b.jobs, 0);
  if (!total) return null;
  const target = q * total;
  let seen = 0;
  let lower = 0;
  for (const seconds of RUN_TIME_BUCKETS) {
    const bucket = buckets.get(String(seconds));
    const jobs = bucket?.jobs ?? 0;
    if (jobs && seen + jobs >= target) {
      const share = (target - seen) / jobs;
      return Math.round((lower + share * (seconds - lower)) * 1000);
    }
    seen += jobs;
    lower = seconds;
  }
  const over = buckets.get(OVER_LAST_BUCKET);
  if (!over?.jobs) return lower * 1000;
  return Math.round(over.runMs / over.jobs);
}

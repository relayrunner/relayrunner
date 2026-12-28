/**
 * Admin › Jobs: how many jobs finished across every installation, by result, in one rollup per
 * installation and hour (src/db/schema.ts). The hourly cron rebuilds the last few hours from the
 * shared rollup and individual jobs. The report, the monthly job cap and the outsized-workspace
 * ping add up those counts.
 */
import { and, eq, gte, lt, notInArray, type SQL, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { countIf, FAILED, OK, PICK } from "../reports/job-sql.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { ROLLUP_REBUILD_HOURS } from "./job-rollup-dirty.ts";

const { jobCount } = schema;

const RESULTS = ["success", "failed", "cancelled"] as const;
type Result = (typeof RESULTS)[number];
type Counts = Record<Result, number>;

/** GitHub's conclusions that count as failed, as History's isFailure (apps/web/src/lib/runs.ts). */
export const FAILED_CONCLUSIONS = ["failure", "timed_out"];

// Whole hours rebuilt on each run: the one that just ended and those before it, for a job whose
// `completed` comes late (a queue retry, a replayed dead letter).
const REBUILD_HOURS = 6;

/**
 * Rebuilds job_count for the last REBUILD_HOURS whole hours, with the same split as
 * History: success, failed (failure or timed out), and anything else that ended as cancelled.
 * Skipped jobs and picks don't count. Rows that didn't change aren't written.
 */
export async function rebuildJobCounts(db: Db, now = Date.now()) {
  const to = Math.floor(now / HOUR_MS) * HOUR_MS;
  const from = to - REBUILD_HOURS * HOUR_MS;
  const lag = ROLLUP_REBUILD_HOURS * HOUR_MS;
  const t = schema.jobTiming;
  // This cron also queues the rollups, so normally they're one hour behind. Their last
  // ROLLUP_REBUILD_HOURS can still receive late jobs without a dirty mark. Read that whole
  // tail once through job_timing_completed_idx, instead of one scan per installation.
  const recent = to - HOUR_MS - lag;
  const raw = (source: SQL, range: SQL) => sql`
    select ${t.installationId}, ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(HOUR_MS))},
      ${countIf(OK)}, ${countIf(FAILED)}, ${countIf(sql`not ${OK} and not ${FAILED}`)}
    from ${source}
    where ${range} and coalesce(${t.conclusion}, '') <> 'skipped' and not ${PICK}
    group by 1, 2`;
  // Split the older hours at each installation's first unsettled hour. Missing state or a
  // dirty day in that range sends both hours to job_timing. Keep the split and both reads
  // in one statement so they see the same marks and jobs.
  await db.run(sql`
    insert into ${jobCount} (installation_id, hour, success, failed, cancelled)
    with windows as materialized (
      select i.id, case when s.built_through > ${from + lag}
        and not exists (select 1 from json_each(s.dirty_days)
          where cast(value as bigint) >= ${utcDay(from)} and cast(value as bigint) < ${recent})
        then min(s.built_through - ${lag}, ${recent}) else ${from} end as raw_from
      from github_installation i left join job_rollup_state s on s.installation_id = i.id
    )
    ${raw(sql`${t}`, sql`${t.completedAt} >= ${recent} and ${t.completedAt} < ${to}`)}
    union all
    ${raw(
      sql`windows w cross join ${t}`,
      sql`w.raw_from < ${recent} and ${t.installationId} = w.id
        and ${t.completedAt} >= w.raw_from and ${t.completedAt} < ${recent}`,
    )}
    union all
    select r.installation_id, r.hour, sum(r.succeeded), sum(r.failed), sum(r.cancelled)
    from windows w cross join job_rollup_hour r
    where w.raw_from > ${from} and r.installation_id = w.id
      and r.hour >= ${from} and r.hour < w.raw_from
    group by 1, 2
    on conflict (installation_id, hour) do update set success = excluded.success,
      failed = excluded.failed, cancelled = excluded.cancelled
    where job_count.success <> excluded.success or job_count.failed <> excluded.failed
      or job_count.cancelled <> excluded.cancelled`);
}

export const JOB_COUNT_RANGES = [1, 7, 30, 90] as const;

export type JobCountReport = {
  totals: Counts;
  /** Per hour with jobs, oldest first. The chart groups them into its bars. */
  hours: (Counts & { at: number })[];
  /** Per installation with jobs, most jobs first. */
  installations: (Counts & { installationId: number })[];
};

const zero = (): Counts => ({ success: 0, failed: 0, cancelled: 0 });
const jobs = (counts: Counts) => counts.success + counts.failed + counts.cancelled;
const sums = {
  success: sql<number>`sum(${jobCount.success})`,
  failed: sql<number>`sum(${jobCount.failed})`,
  cancelled: sql<number>`sum(${jobCount.cancelled})`,
};

/**
 * Jobs that finished over the last `days`: from the start of the hour a day ago, or else from UTC
 * midnight `days` ago, so the per-day breakdown covers exactly the chart's range. Installations in
 * `exclude` (our own, a handful) are left out, taking their hours out of the chart.
 */
export async function jobCountReport(
  db: Db,
  { days, exclude = [], now = Date.now() }: { days: number; exclude?: number[]; now?: number },
): Promise<JobCountReport> {
  const unit = days <= 1 ? HOUR_MS : DAY_MS;
  const since = new Date(Math.floor((now - days * DAY_MS) / unit) * unit);
  const kept = and(
    gte(jobCount.hour, since),
    exclude.length ? notInArray(jobCount.installationId, exclude) : undefined,
  );
  const [perHour, perInstallation] = await Promise.all([
    db
      .select({ hour: jobCount.hour, ...sums })
      .from(jobCount)
      .where(kept)
      .groupBy(jobCount.hour),
    db
      .select({ installationId: jobCount.installationId, ...sums })
      .from(jobCount)
      .where(kept)
      .groupBy(jobCount.installationId),
  ]);
  const totals = zero();
  const hours = perHour
    .map(({ hour, ...counts }) => {
      for (const result of RESULTS) totals[result] += counts[result];
      return { at: hour.getTime(), ...counts };
    })
    .filter((row) => jobs(row) > 0)
    .toSorted((a, b) => a.at - b.at);
  return {
    totals,
    hours,
    installations: perInstallation.toSorted((a, b) => jobs(b) - jobs(a)),
  };
}

/** Jobs the installation finished from `from` up to `to` (no end when left out). */
export async function finishedJobs(db: Db, installationId: number, from: Date, to?: Date) {
  const [row] = await db
    .select({
      jobs: sql<number>`coalesce(sum(${jobCount.success} + ${jobCount.failed} + ${jobCount.cancelled}), 0)`,
    })
    .from(jobCount)
    .where(
      and(
        eq(jobCount.installationId, installationId),
        gte(jobCount.hour, from),
        to ? lt(jobCount.hour, to) : undefined,
      ),
    );
  return Number(row?.jobs ?? 0);
}

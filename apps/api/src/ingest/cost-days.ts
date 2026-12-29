// Daily cost history (schema.costDay): job_timing's cost columns (./job-cost.ts) summed per UTC
// day, how the jobs were paid for, provider and repo. job_timing keeps its raw rows for
// RAW_RETENTION_DAYS, so spend over a recent range reads those; cost_day holds everything older,
// for good. Two statements write it, each meant to run in the same D1 batch as the delete of the
// job_timing rows it sums, so no job is ever counted twice or lost:
//
// - costDayRollup: a whole day, as rollUpJobTimings moves it out of job_timing.
// - costDayFlush: an installation's rows, a day at a time, as an uninstall or an operator's delete
//   deletes them (src/operator/admin-delete.ts).
import type { Db } from "../db/index.ts";

const DAY_MS = 86_400_000;

// Sums job_timing's costed rows that match `where` into cost_day, adding to a day already there
// (a late job that finished on a day already rolled up lands in the next run).
const costDaySql = (where: string) => `
  insert into cost_day (
    installation_id, github_account_id, day, usage_type, provider, repository_id,
    jobs, cost_micros, included_micros
  )
  select t.installation_id, i.account_id, t.completed_at - (t.completed_at % ${DAY_MS}),
    t.usage_type, coalesce(t.provider, ''), t.repository_id,
    count(*), sum(coalesce(t.cost_micros, 0)), sum(coalesce(t.included_micros, 0))
  from job_timing t
  join github_installation i on i.id = t.installation_id
  where ${where} and t.completed_at is not null and t.usage_type is not null
  group by t.installation_id, i.account_id, t.completed_at - (t.completed_at % ${DAY_MS}),
    t.usage_type, coalesce(t.provider, ''), t.repository_id
  on conflict (installation_id, day, usage_type, provider, repository_id) do update set
    jobs = cost_day.jobs + excluded.jobs,
    cost_micros = cost_day.cost_micros + excluded.cost_micros,
    included_micros = cost_day.included_micros + excluded.included_micros`;

const ROLLUP_SQL = costDaySql("t.completed_at >= ?1 and t.completed_at < ?2");
const FLUSH_SQL = costDaySql(
  "t.installation_id = ?1 and t.completed_at >= ?2 and t.completed_at < ?3",
);

/** Sums the jobs that finished in [start, end) into cost_day. Batch it with their delete. */
export const costDayRollup = (db: Db, start: number, end: number) =>
  db.$client.prepare(ROLLUP_SQL).bind(start, end);

/**
 * Sums the installation's jobs that finished in [start, end) into cost_day, or every finished one.
 * Batch it with their delete.
 */
export const costDayFlush = (
  db: Db,
  installationId: number,
  start = 0,
  end = Number.MAX_SAFE_INTEGER,
) => db.$client.prepare(FLUSH_SQL).bind(installationId, start, end);

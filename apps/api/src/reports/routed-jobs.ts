// What RelayRunner routed for a workspace: how many jobs and billed minutes a pick sent to a runner.
//
// A job was routed when a pick in its run attempt answered one of its `runs-on` labels. GitHub's
// "Re-run failed jobs" doesn't run a pick that passed again, so a later attempt with no pick of its
// own uses the latest earlier attempt's picks: the re-run job still goes where the router sent it.
// Picks themselves, skipped jobs and jobs no runner started aren't counted, as on the rest of the
// Usage page.
//
// The totals come from the shared job rollup (src/ingest/job-rollup.ts), which keeps each hour's jobs
// by the step that routed them. Working the rule out per job over two months took D1 seconds for a
// busy workspace, and D1 runs one query at a time. Single jobs are read only where an hour's sums
// won't do (unsettledStretches), so the totals match the rest of the page to the millisecond, and
// for a filtered report, since the rollup doesn't know a job's repo, workflow or author.
//
// job_timing keeps single jobs for RAW_RETENTION_DAYS. When the hourly cron moves a day out of
// it, the day's routed jobs go into routed_job_day (routedDayRollup), which keeps every day for
// good. The rollup's hours last longer than that, so they're read from the day after
// routed_job_day's last one, and no job is counted twice.
import type { RoutedSums, RoutedTotals, RunFilters } from "@relayrunner/api-types";
import { hasRunFilters } from "@relayrunner/api-types";
import { sql, type SQLWrapper } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { DAY_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import { unsettledStretches } from "./job-rollup-read.ts";
import { BILLED_MINUTES, jobRoutingPick, RAN, windowWhere } from "./job-sql.ts";
import type { ReportWindow, Window } from "./report-window.ts";
import { jobFilterSql } from "./run-filters.ts";

const job = schema.jobTiming;
const day = schema.routedJobDay;
const hour = schema.jobRollupHour;

/** Adds the routed jobs that finished in [start, end), one UTC day, to routed_job_day. */
export function routedDayRollup(db: Db, start: number, end: number) {
  return db
    .insert(day)
    .select(
      sql`select ${job.installationId}, ${start}, count(*), sum(${BILLED_MINUTES}) from ${job}
        where ${job.completedAt} >= ${start} and ${job.completedAt} < ${end} and ${RAN}
          and ${jobRoutingPick} is not null
        group by ${job.installationId}`,
    )
    .onConflictDoUpdate({
      target: [day.installationId, day.day],
      set: {
        jobs: sql`${day.jobs} + excluded.jobs`,
        billedMinutes: sql`${day.billedMinutes} + excluded.billed_minutes`,
      },
    });
}

/**
 * The workspace's routed jobs and minutes in the window, with the window before it for the trend
 * and everything kept. The trend is null when the window before reaches past what's kept. With run
 * filters, only single jobs are read, and nothing is reported as kept.
 */
export async function routedTotals(
  db: Db,
  workspace: { id: string; installationId: number },
  window: ReportWindow,
  filters: RunFilters = {},
  now = Date.now(),
): Promise<RoutedTotals> {
  const cutoff = utcDay(now - RAW_RETENTION_DAYS * DAY_MS);
  if (hasRunFilters(filters)) {
    const hasPrior = window.prior.from >= cutoff;
    const since = hasPrior ? window.prior.from : window.from;
    const { current, prior } = await filteredSums(db, workspace.id, window, filters, since);
    return { ...current, prior: hasPrior ? prior : null, kept: null };
  }
  const { installationId } = workspace;
  const older = await daySums(db, installationId, window);
  const from = older?.last == null ? 0 : older.last + DAY_MS;
  const parts = [older, ...(await recentSums(db, installationId, window, from))];
  const add = (key: "all" | "current" | "prior"): RoutedSums => ({
    jobs: parts.reduce((sum, part) => sum + (part?.[key].jobs ?? 0), 0),
    minutes: parts.reduce((sum, part) => sum + (part?.[key].minutes ?? 0), 0),
  });
  const all = add("all");
  const since = Math.min(...parts.map((part) => part?.since ?? Infinity));
  return {
    ...add("current"),
    prior: window.prior.from >= (older?.since ?? cutoff) ? add("prior") : null,
    kept: all.jobs > 0 ? { since: utcDay(since), ...all } : null,
  };
}

interface SumsRow {
  since: number | null;
  last: number | null;
  jobs: number | null;
  minutes: number | null;
  current_jobs: number | null;
  current_minutes: number | null;
  prior_jobs: number | null;
  prior_minutes: number | null;
}

/**
 * Sums of `jobs` and `minutes` (per row) over rows timed by `at`: all of them, and those in the
 * window and the window before, so one scan answers all three.
 */
function sumsSelect(at: SQLWrapper, jobs: SQLWrapper, minutes: SQLWrapper, window: ReportWindow) {
  const within = (value: SQLWrapper, { from, to }: Window) =>
    sql`sum(case when ${at} >= ${from} and ${at} < ${to} then ${value} else 0 end)`;
  return sql`select min(${at}) as since, max(${at}) as last, sum(${jobs}) as jobs, sum(${minutes}) as minutes,
    ${within(jobs, window)} as current_jobs, ${within(minutes, window)} as current_minutes,
    ${within(jobs, window.prior)} as prior_jobs, ${within(minutes, window.prior)} as prior_minutes`;
}

const sumsOf = (row: SumsRow | undefined) => {
  const sums = (jobs: number | null | undefined, minutes: number | null | undefined) => ({
    jobs: Number(jobs ?? 0),
    minutes: Number(minutes ?? 0),
  });
  return {
    since: row?.since ? Number(row.since) : null,
    last: row?.last ? Number(row.last) : null,
    all: sums(row?.jobs, row?.minutes),
    current: sums(row?.current_jobs, row?.current_minutes),
    prior: sums(row?.prior_jobs, row?.prior_minutes),
  };
};

// The routed jobs that finished since `since` and match the filters, from job_timing.
async function filteredSums(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  filters: RunFilters,
  since: number,
) {
  const [row] = await db.all<SumsRow>(sql`
    ${sumsSelect(job.completedAt, sql`1`, BILLED_MINUTES, window)} from ${job}
    where ${windowWhere(workspaceId, new Date(since), window.to)}
      and ${jobFilterSql(filters)} and ${jobRoutingPick} is not null`);
  return sumsOf(row);
}

// Every routed job that finished since `from`: the hours the job rollup holds whole, and the single
// jobs of the stretches it doesn't. No window starts or ends inside one of those hours.
async function recentSums(db: Db, installationId: number, window: ReportWindow, from: number) {
  const { prior } = window;
  const edges = [window.from, window.to, prior.from, prior.to];
  const stretches = JSON.stringify(await unsettledStretches(db, installationId, from, edges));
  const starts = sql`json_extract(stretch.value, '$[0]')`;
  const ends = sql`json_extract(stretch.value, '$[1]')`;
  const [hours] = await db.all<SumsRow>(sql`
    ${sumsSelect(hour.hour, hour.jobs, hour.roundedMinutes, window)} from ${hour}
    where ${hour.installationId} = ${installationId} and ${hour.hour} >= ${from}
      and ${hour.step} <> '' and ${hour.ran} = 1
      and not exists (select 1 from json_each(${stretches}) as stretch
        where ${hour.hour} >= ${starts} and ${hour.hour} < ${ends})`);
  // cross join: each stretch looks its jobs up in job_timing_installation_idx, in that order.
  const [jobs] = await db.all<SumsRow>(sql`
    ${sumsSelect(job.completedAt, sql`1`, BILLED_MINUTES, window)}
    from json_each(${stretches}) as stretch cross join ${job}
    where ${job.installationId} = ${installationId}
      and ${job.completedAt} >= ${starts} and ${job.completedAt} < ${ends}
      and ${RAN} and ${jobRoutingPick} is not null`);
  return [sumsOf(hours), sumsOf(jobs)];
}

// routed_job_day's days, which hold each day's sums. Null until its migration has run.
async function daySums(db: Db, installationId: number, window: ReportWindow) {
  try {
    const [row] = await db.all<SumsRow>(sql`
      ${sumsSelect(day.day, day.jobs, day.billedMinutes, window)} from ${day}
      where ${day.installationId} = ${installationId}`);
    return sumsOf(row);
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/**
 * What RelayRunner routed, kept per installation, UTC hour, runner order step and runner size in
 * routed_usage_hour (src/db/schema.ts): jobs, how they ended, run time and rounded minutes, waits and
 * costs. Admin views and the hourly PostHog summary (src/operator/routed-usage-events.ts) read it,
 * so neither reads single jobs.
 *
 * A job counts when a pick routed it (jobRoutingPick, the Usage page's rule). The hourly cron
 * rebuilds the last REBUILD_HOURS whole hours from job_timing, and once a day the last
 * REBUILD_DAYS whole days, one day per query, for late jobs and costs made final later (a receipt,
 * a provider's usage report). Writes are one per row that changed, never one per job, and the
 * webhook path doesn't touch it. rebuildRoutedUsage can rebuild any range job_timing still holds,
 * after a cost rule changes. Rows older than ROUTED_USAGE_HOURLY_DAYS move to routed_usage_day,
 * one day per run.
 */
import { and, gte, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { BILLED_MINUTES, DURATION_MS, FAILED, OK, RAN, WAIT_MS } from "../reports/job-sql.ts";
import { jobRoutingPick } from "../reports/routed-jobs.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { COST_BASIS } from "./job-cost.ts";
import { hostedRunner, waitKey } from "./runner-waits.ts";

const hourly = schema.routedUsageHour;
const daily = schema.routedUsageDay;

/** Whole hours rebuilt every hour: the one that just ended and those before it. */
export const REBUILD_HOURS = 3;
/** Whole UTC days before today rebuilt once a day, at ROUTED_USAGE_DAYS_HOUR. */
const REBUILD_DAYS = 3;
/** The UTC hour the hourly cron rebuilds the last days: after runner waits, at a quiet hour. */
export const ROUTED_USAGE_DAYS_HOUR = 2;
/** Days kept per hour before a day's rows move to routed_usage_day. */
export const ROUTED_USAGE_HOURLY_DAYS = 90;
// Statements per D1 batch.
const BATCH = 100;

const COUNTERS = [
  "jobs",
  "succeeded",
  "failed",
  "cancelled",
  "runMs",
  "roundedMinutes",
  "waitMs",
  "waitedJobs",
  "costMicros",
  "includedMicros",
  "costedJobs",
  "estimatedJobs",
] as const;
type Counter = (typeof COUNTERS)[number];
type Counts = Record<Counter, number>;

export interface RoutedUsageKey {
  installationId: number;
  hour: number;
  step: string;
  platform: string;
  vcpus: number;
}
export type RoutedUsageRow = RoutedUsageKey & Counts;

const keyOf = (row: RoutedUsageKey) =>
  `${row.installationId}:${row.hour}:${row.step}:${row.platform}:${row.vcpus}`;

/** A routed job's step and runner size: runner_wait_day's platform and vCPUs, else other and 0. */
export function usageKey(step: string | null, labels: string[], runnerGroupName: string | null) {
  const runner = hostedRunner(labels, runnerGroupName);
  return {
    step: step ?? "unknown",
    ...(runner ? waitKey(runner) : { platform: "other", vcpus: 0 }),
  };
}

/**
 * Sums routed jobs that finished in [from, to) per installation, hour, step and label set, in one
 * query over job_timing_completed_idx, then classifies each label set once. The cross join keeps
 * job_timing as the outer loop (SQLite doesn't reorder it), so each job reads its pick by key.
 */
export async function routedUsage(db: Db, from: number, to: number): Promise<RoutedUsageRow[]> {
  const t = schema.jobTiming;
  const queued = sql`${t.queuedAt} is not null`;
  const groups = await db.all<
    Counts & {
      installationId: number;
      hour: number;
      step: string | null;
      labels: string;
      runnerGroupName: string | null;
    }
  >(sql`
    select ${t.installationId} as installationId,
      ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(HOUR_MS))} as hour,
      rd.step as step, ${t.labels} as labels, ${t.runnerGroupName} as runnerGroupName,
      count(*) as jobs, sum(${OK}) as succeeded, sum(${FAILED}) as failed,
      sum(not ${OK} and not ${FAILED}) as cancelled,
      sum(${DURATION_MS}) as runMs, sum(${BILLED_MINUTES}) as roundedMinutes,
      sum(case when ${queued} then max(0, ${WAIT_MS}) else 0 end) as waitMs,
      sum(${queued}) as waitedJobs,
      coalesce(sum(${t.costMicros}), 0) as costMicros,
      coalesce(sum(${t.includedMicros}), 0) as includedMicros,
      count(${t.costMicros}) as costedJobs,
      sum(coalesce(${t.costBasis} = ${COST_BASIS.estimated}, 0)) as estimatedJobs
    from ${t} cross join route_decision as rd on rd.id = ${jobRoutingPick}
    where ${t.completedAt} >= ${from} and ${t.completedAt} < ${to} and ${RAN}
    group by 1, 2, 3, 4, 5`);
  const rows = new Map<string, RoutedUsageRow>();
  for (const group of groups) {
    const labels = JSON.parse(group.labels) as string[];
    const key = {
      installationId: Number(group.installationId),
      hour: Number(group.hour),
      ...usageKey(group.step, labels, group.runnerGroupName),
    };
    const id = keyOf(key);
    const row =
      rows.get(id) ??
      ({ ...key, ...Object.fromEntries(COUNTERS.map((c) => [c, 0])) } as RoutedUsageRow);
    for (const counter of COUNTERS) row[counter] += Number(group[counter] ?? 0);
    rows.set(id, row);
  }
  return [...rows.values()];
}

async function inBatches(db: Db, statements: Parameters<Db["batch"]>[0][number][]) {
  for (let at = 0; at < statements.length; at += BATCH) {
    const [first, ...rest] = statements.slice(at, at + BATCH);
    if (first) await db.batch([first, ...rest]);
  }
}

/**
 * Rebuilds routed_usage_hour for [from, to), whole hours, from job_timing: rows that changed are
 * written, rows no job is left in are deleted, and the rest aren't touched. A row's sent_at stays.
 */
export async function rebuildRoutedUsage(db: Db, from: number, to: number) {
  const rows = await routedUsage(db, from, to);
  const fresh = new Set(rows.map(keyOf));
  const existing = await db
    .select({
      installationId: hourly.installationId,
      hour: sql<number>`${hourly.hour}`,
      step: hourly.step,
      platform: hourly.platform,
      vcpus: hourly.vcpus,
    })
    .from(hourly)
    .where(and(gte(hourly.hour, new Date(from)), lt(hourly.hour, new Date(to))));
  const excluded = (counter: Counter) => sql.raw(`excluded.${hourly[counter].name}`);
  const statements = [
    ...existing
      .filter((row) => !fresh.has(keyOf({ ...row, hour: Number(row.hour) })))
      .map((row) =>
        db.delete(hourly).where(
          sql`${hourly.installationId} = ${row.installationId} and ${hourly.hour} = ${row.hour}
              and ${hourly.step} = ${row.step} and ${hourly.platform} = ${row.platform}
              and ${hourly.vcpus} = ${row.vcpus}`,
        ),
      ),
    ...rows.map((row) =>
      db
        .insert(hourly)
        .values({ ...row, hour: new Date(row.hour) })
        .onConflictDoUpdate({
          target: [hourly.installationId, hourly.hour, hourly.step, hourly.platform, hourly.vcpus],
          set: Object.fromEntries(COUNTERS.map((counter) => [counter, excluded(counter)])),
          setWhere: sql.join(
            COUNTERS.map((counter) => sql`${hourly[counter]} <> ${excluded(counter)}`),
            sql` or `,
          ),
        }),
    ),
  ];
  await inBatches(db, statements);
  return rows.length;
}

/**
 * Moves the oldest day of routed_usage_hour older than ROUTED_USAGE_HOURLY_DAYS into
 * routed_usage_day, adding to a day row that's already there. One day per run, so a long gap
 * catches up a day an hour. Returns the day moved, or null.
 */
export async function compactRoutedUsage(db: Db, now = Date.now()) {
  const cutoff = utcDay(now) - ROUTED_USAGE_HOURLY_DAYS * DAY_MS;
  const [oldest] = await db.select({ hour: sql<number | null>`min(${hourly.hour})` }).from(hourly);
  if (oldest?.hour == null || Number(oldest.hour) >= cutoff) return null;
  const day = utcDay(Number(oldest.hour));
  const end = day + DAY_MS;
  const sums = sql.join(
    COUNTERS.map((counter) => sql`sum(${hourly[counter]})`),
    sql`, `,
  );
  await db.batch([
    db
      .insert(daily)
      .select(
        sql`select ${hourly.installationId}, ${hourly.step}, ${hourly.platform}, ${hourly.vcpus},
          ${day}, ${sums}
        from ${hourly} where ${hourly.hour} >= ${day} and ${hourly.hour} < ${end}
        group by 1, 2, 3, 4`,
      )
      .onConflictDoUpdate({
        target: [daily.installationId, daily.day, daily.step, daily.platform, daily.vcpus],
        set: Object.fromEntries(
          COUNTERS.map((c) => [c, sql`${daily[c]} + ${sql.raw(`excluded.${daily[c].name}`)}`]),
        ),
      }),
    db.delete(hourly).where(and(gte(hourly.hour, new Date(day)), lt(hourly.hour, new Date(end)))),
  ]);
  return day;
}

/**
 * The hourly cron's entry: rebuilds the last REBUILD_HOURS hours, at ROUTED_USAGE_DAYS_HOUR the
 * last REBUILD_DAYS whole days one at a time, then moves a day past ROUTED_USAGE_HOURLY_DAYS out.
 */
export async function refreshRoutedUsage(db: Db, now = Date.now()) {
  const to = Math.floor(now / HOUR_MS) * HOUR_MS;
  await rebuildRoutedUsage(db, to - REBUILD_HOURS * HOUR_MS, to);
  if (new Date(now).getUTCHours() === ROUTED_USAGE_DAYS_HOUR) {
    const today = utcDay(now);
    for (let days = REBUILD_DAYS; days >= 1; days -= 1)
      await rebuildRoutedUsage(db, today - days * DAY_MS, today - (days - 1) * DAY_MS);
  }
  await compactRoutedUsage(db, now);
}

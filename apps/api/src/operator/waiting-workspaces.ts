/**
 * Tells operators when a workspace's routed jobs keep waiting for a runner, so someone can reach
 * out before it gives up: of those that finished in the last 24 hours, at least LONG_WAIT_MIN_JOBS
 * and LONG_WAIT_SHARE waited over 15 minutes, on any kind of runner, whether they then started or
 * were cancelled first. Jobs the workspace sent to a runner itself don't count, nor do jobs still
 * waiting. The 15-minute cron checks once an hour, and a workspace is pinged again only once a day
 * has passed since its last ping. Our own workspaces and test accounts are left out.
 */
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { histogramBucket } from "../ingest/job-histogram.ts";
import { NOT_PICKED_UP } from "../reports/job-sql.ts";
import { jobRoutingPick } from "../reports/routed-jobs.ts";
import { DAY_MS, HOUR_MS, utcDayKey } from "../time.ts";
import { loadExclusions, pingKey } from "./operator-pings.ts";
import { enqueueOperatorPing, type LongWaits } from "./ping-queue.ts";
import { parseGithubIds } from "./test-accounts.ts";

export const LONG_WAIT_MIN_JOBS = 20;
export const LONG_WAIT_SHARE = 0.2;
const LONG_WAIT_MS = 15 * 60_000;

// The first histogram buckets that hold only waits this long: both times are bucket edges.
const OVER_15_MIN = histogramBucket(LONG_WAIT_MS);
const OVER_1_HOUR = histogramBucket(HOUR_MS);

type WorkspaceWaits = LongWaits & { workspaceId: string };

const isWaiting = ({ jobs, over15m }: Pick<LongWaits, "jobs" | "over15m">) =>
  over15m >= LONG_WAIT_MIN_JOBS && over15m >= jobs * LONG_WAIT_SHARE;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/**
 * The workspaces past both thresholds in the 24 hours before `at`, the most long waits first.
 *
 * Database cost: the cross join makes SQLite start from the workspaces and seek each one's day in
 * job_rollup_hour by its primary key, rather than scan every hour kept. The rollup counts jobs that
 * never started but not how long they waited, so those are read from job_timing, only for a
 * workspace that would pass if they all waited.
 */
export async function waitingWorkspaces(db: Db, at: Date, ignoredGithubIds: number[] = []) {
  const { workspace, jobRollupHour: rollup } = schema;
  const jobsFrom = (bucket: number) =>
    sql`(select coalesce(sum(value), 0) from json_each(${rollup.waitHist})
      where cast(key as integer) >= ${bucket})`;
  // A row per workspace and runner order step.
  const rows = await db.all<{
    workspaceId: string;
    installationId: number;
    step: string;
    started: number;
    over15m: number;
    over1h: number;
    unstarted: number;
  }>(sql`
    select ${workspace.id} as workspaceId, ${workspace.installationId} as installationId,
      ${rollup.step} as step,
      sum(${rollup.waitedJobs}) as started,
      sum(${jobsFrom(OVER_15_MIN)}) as over15m,
      sum(${jobsFrom(OVER_1_HOUR)}) as over1h,
      sum(case when ${rollup.ran} then 0 else ${rollup.jobs} end) as unstarted
    from ${workspace} cross join ${rollup}
    where ${rollup.installationId} = ${workspace.installationId}
      and ${rollup.hour} >= ${at.getTime() - DAY_MS} and ${rollup.hour} < ${at.getTime()}
      and ${rollup.step} <> ''
    group by 1, 2, 3`);

  const candidates = [...Map.groupBy(rows, (row) => row.workspaceId).values()].filter((steps) => {
    const unstarted = sum(steps.map((row) => row.unstarted));
    return isWaiting({
      jobs: sum(steps.map((row) => row.started)) + unstarted,
      over15m: sum(steps.map((row) => row.over15m)) + unstarted,
    });
  });
  if (!candidates.length) return [];
  const { ours } = await loadExclusions(db, ignoredGithubIds);

  const waiting: WorkspaceWaits[] = [];
  for (const steps of candidates) {
    const { workspaceId, installationId } = steps[0]!;
    if (ours.has(workspaceId)) continue;
    const gaveUp = steps.some((row) => row.unstarted)
      ? await longUnstartedJobs(db, installationId, at)
      : [];
    const longByStep = new Map(steps.map((row) => [row.step, row.over15m]));
    for (const row of gaveUp) longByStep.set(row.step, (longByStep.get(row.step) ?? 0) + row.jobs);
    const neverRan = sum(gaveUp.map((row) => row.jobs));
    const waits = {
      workspaceId,
      jobs: sum(steps.map((row) => row.started)) + neverRan,
      over15m: sum([...longByStep.values()]),
      over1h: sum([...steps, ...gaveUp].map((row) => row.over1h)),
      neverRan,
      step: [...longByStep].sort((a, b) => b[1] - a[1])[0]![0],
    };
    if (isWaiting(waits)) waiting.push(waits);
  }
  return waiting.sort((a, b) => b.over15m - a.over15m);
}

/**
 * An installation's routed jobs that ended in the 24 hours before `at` without a runner, after
 * waiting over 15 minutes, per runner order step. Reads job_timing_installation_idx, and the pick
 * of the jobs left.
 */
function longUnstartedJobs(db: Db, installationId: number, at: Date) {
  const t = schema.jobTiming;
  const waited = sql`(${t.completedAt} - ${t.queuedAt})`;
  return db.all<{ step: string; jobs: number; over1h: number }>(sql`
    select coalesce(rd.step, 'unknown') as step, count(*) as jobs,
      sum(${waited} >= ${HOUR_MS}) as over1h
    from ${t} cross join route_decision as rd
    where ${t.installationId} = ${installationId}
      and ${t.completedAt} >= ${at.getTime() - DAY_MS} and ${t.completedAt} < ${at.getTime()}
      and ${NOT_PICKED_UP} and ${waited} >= ${LONG_WAIT_MS}
      and rd.id = ${jobRoutingPick}
    group by 1`);
}

/**
 * The 15-minute cron's entry: once an hour, at half past, when the hourly job rollup queued on the
 * hour is done, queues a ping for each workspace not pinged in the last day.
 */
export async function pingWaitingWorkspaces(env: Env, db: Db, at = new Date()) {
  if (at.getUTCMinutes() < 30 || at.getUTCMinutes() >= 45) return 0;
  const found = await waitingWorkspaces(
    db,
    at,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  );
  if (!found.length) return 0;
  const since = new Date(at.getTime() - DAY_MS);
  const pingFor = (waits: WorkspaceWaits, day: Date) =>
    ({ kind: "long_waits", day: utcDayKey(day.getTime()), ...waits }) as const;
  // A ping from the last 24 hours is keyed by today or yesterday. The keys go in as one JSON
  // parameter, looked up by primary key: the table keeps every ping ever sent.
  const keysOf = (waits: WorkspaceWaits) => [at, since].map((day) => pingKey(pingFor(waits, day)));
  const sent = schema.operatorPingSent;
  const recent = await db
    .select({ key: sent.key })
    .from(sent)
    .where(
      sql`${sent.key} in (select value from json_each(${JSON.stringify(found.flatMap(keysOf))}))
        and ${sent.sentAt} >= ${since.getTime()}`,
    );
  const pinged = new Set<string | null>(recent.map((row) => row.key));
  const due = found.filter((waits) => !keysOf(waits).some((key) => pinged.has(key)));
  await Promise.all(due.map((waits) => enqueueOperatorPing(pingFor(waits, at))));
  return due.length;
}

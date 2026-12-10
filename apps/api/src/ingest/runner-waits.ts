/**
 * How long jobs waited for a hosted runner, kept per UTC day in runner_wait_day so a public
 * comparison of runners (#492) can later report each runner's median wait and the share of jobs
 * started within a minute, over any range and long after job_timing drops single jobs.
 *
 * The hourly cron rebuilds the last two UTC days from job_timing's finished jobs once a day
 * (rebuildRunnerWaits), so the rollup costs a write per runner and day rather than per job. Only
 * GitHub-hosted runners and hosted providers count: a runner is kept as its provider, platform and
 * vCPUs, never its label, since labels can carry names people chose (Namespace profiles, larger
 * runners) or run ids (RunsOn). Self-hosted runners and machines aren't counted.
 */
import { environmentFor, environmentProvider } from "../reports/environments.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { labelOfEnvironment, runnerPlatform, type RunnerSize } from "@relayrunner/providers";
import { and, gte, isNotNull, lt, ne, not, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { WAIT_BUCKETS } from "../db/schema.ts";
import { PICK } from "../reports/job-sql.ts";

const table = schema.runnerWaitDay;

// Who runs a job but isn't a hosted runner anyone could pick for a comparison.
const NOT_HOSTED = new Set(["machine", "self-hosted", "other", "container"]);

/** The hosted runner a job ran on: its provider (`github` or a hosted provider) and label. */
export interface HostedRunner {
  provider: string;
  // For GitHub, the standard runner's rate (`linux-2-core`), else the label itself.
  label: string;
  size?: RunnerSize;
}

/** The hosted runner a job asked for, or null for a machine or a runner people host themselves. */
export function hostedRunner(
  labels: string[],
  runnerGroupName: string | null,
): HostedRunner | null {
  const env = environmentFor(labels, runnerGroupName, null);
  const provider = environmentProvider(env);
  if (NOT_HOSTED.has(provider)) return null;
  return { provider, label: labelOfEnvironment(env.key), size: env.size };
}

/** A job that just finished, as the rollups in this file and src/providers/prices/provider-spend.ts read it. */
export interface FinishedJob {
  installationId: number;
  runner: HostedRunner | null;
  // Null when no runner ever took the job (cancelled while queued).
  runnerName: string | null;
  queuedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date;
  // False when the runner failed the job before any of its steps started.
  ranSteps: boolean | null;
  conclusion: string | null;
}

/** runner_wait_day's key for a hosted runner: never its label, which can be someone's own name. */
export function waitKey({ provider, label, size }: HostedRunner) {
  return {
    provider,
    platform: runnerPlatform(provider, label) ?? "other",
    vcpus: size?.vcpus ?? 0,
  };
}

const BUCKETS = Object.entries(WAIT_BUCKETS) as [keyof typeof WAIT_BUCKETS, number][];

/** The wait bucket column a wait lands in. */
export function waitBucket(waitMs: number): keyof typeof WAIT_BUCKETS {
  return BUCKETS.find(([, under]) => waitMs < under)![0];
}

// The UTC hour the cron rebuilds the days before today, once the last late webhooks are in.
const REBUILD_HOUR = 1;
// Days before today rebuilt each time: yesterday, and the day before in case that run failed.
const REBUILD_DAYS = 2;

type WaitRow = typeof table.$inferInsert;

/**
 * Rebuilds runner_wait_day for the REBUILD_DAYS whole UTC days before `now` from job_timing, at
 * REBUILD_HOUR only. A job counts when a hosted runner took it (picks and skipped jobs left out).
 * Rows that didn't change aren't written.
 */
export async function rebuildRunnerWaits(db: Db, now = Date.now()) {
  if (new Date(now).getUTCHours() !== REBUILD_HOUR) return;
  const to = utcDay(now);
  const t = schema.jobTiming;
  const jobs = await db
    .select({
      installationId: t.installationId,
      labels: t.labels,
      runnerGroupName: t.runnerGroupName,
      queuedAt: t.queuedAt,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      ranSteps: t.ranSteps,
      conclusion: t.conclusion,
    })
    .from(t)
    .where(
      and(
        gte(t.completedAt, new Date(to - REBUILD_DAYS * DAY_MS)),
        lt(t.completedAt, new Date(to)),
        isNotNull(t.runnerName),
        isNotNull(t.queuedAt),
        isNotNull(t.startedAt),
        ne(sql`coalesce(${t.conclusion}, '')`, "skipped"),
        not(PICK),
      ),
    );
  const rows = new Map<string, WaitRow>();
  for (const job of jobs) {
    const runner = hostedRunner(job.labels, job.runnerGroupName);
    if (!runner) continue;
    const day = utcDay(job.completedAt!.getTime());
    const key = { day: new Date(day), ...waitKey(runner), installationId: job.installationId };
    const id = `${day}:${key.provider}:${key.platform}:${key.vcpus}:${key.installationId}`;
    const row = rows.get(id) ?? { ...key, jobs: 0, waitMs: 0, runnerFailures: 0 };
    const waitMs = Math.max(0, job.startedAt!.getTime() - job.queuedAt!.getTime());
    const bucket = waitBucket(waitMs);
    row.jobs! += 1;
    row.waitMs! += waitMs;
    row[bucket] = (row[bucket] ?? 0) + 1;
    if (job.ranSteps === false && job.conclusion === "failure") row.runnerFailures! += 1;
    rows.set(id, row);
  }
  const upserts = [...rows.values()].map((row) =>
    db
      .insert(table)
      .values(row)
      .onConflictDoUpdate({
        target: [table.day, table.provider, table.platform, table.vcpus, table.installationId],
        set: Object.fromEntries(
          COUNTERS.map((column) => [column, sql.raw(`excluded.${table[column].name}`)]),
        ),
        setWhere: sql.join(
          COUNTERS.map(
            (column) => sql`${table[column]} <> ${sql.raw(`excluded.${table[column].name}`)}`,
          ),
          sql` or `,
        ),
      }),
  );
  for (let at = 0; at < upserts.length; at += BATCH)
    await db.batch(upserts.slice(at, at + BATCH) as [(typeof upserts)[number]]);
}

const COUNTERS = [
  "jobs",
  "waitMs",
  "runnerFailures",
  ...BUCKETS.map(([bucket]) => bucket),
] as const;
const BATCH = 50;

/**
 * How long jobs waited for a hosted runner, kept per UTC day in runner_wait_day so a public
 * comparison of runners (#492) can later report each runner's median wait and the share of jobs
 * started within a minute, over any range and long after job_timing drops single jobs.
 *
 * A daily cron rebuilds the last two UTC days from job_timing's finished jobs (rebuildRunnerWaits),
 * so the rollup costs a write per runner and day rather than per job. Only
 * GitHub-hosted runners and hosted providers count: a runner is kept as its provider, platform and
 * vCPUs, never its label, since labels can carry names people chose (Namespace profiles, larger
 * runners) or run ids (RunsOn). Self-hosted runners and machines aren't counted.
 */
import { environmentFor, environmentProvider } from "../reports/environments.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { labelOfEnvironment, runnerPlatform, type RunnerSize } from "@relayrunner/providers";
import { and, gte, isNotNull, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { WAIT_BUCKETS } from "../db/schema.ts";
import { RAN, RUNNER_FAILED, WAIT_MS } from "../reports/job-sql.ts";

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

// Days before today rebuilt each time: yesterday, and the two before in case a daily run failed.
const REBUILD_DAYS = 3;
/** The UTC hour the hourly cron rebuilds runner waits: early, once yesterday's late jobs are in. */
export const RUNNER_WAITS_HOUR = 1;
// The counters a rebuild sets, and the columns they live in.
const COUNTERS = [
  "jobs",
  "waitMs",
  "runnerFailures",
  ...BUCKETS.map(([bucket]) => bucket),
] as const;
type Counter = (typeof COUNTERS)[number];

/**
 * Rebuilds runner_wait_day for the REBUILD_DAYS whole UTC days before `now` from job_timing, once
 * a day. A job counts when a hosted runner took it (picks and skipped jobs left out). Jobs are
 * summed per label set in SQL, and each label set is classified once. Rows that didn't change
 * aren't written.
 */
export async function rebuildRunnerWaits(db: Db, now = Date.now()) {
  const to = utcDay(now);
  const t = schema.jobTiming;
  // Each bucket's jobs: those that waited under its limit and at least the one before it.
  const wait = sql`max(0, ${WAIT_MS})`;
  const buckets = BUCKETS.map(([bucket, under], index) => {
    const over = index ? BUCKETS[index - 1][1] : 0;
    const below = Number.isFinite(under) ? sql` and ${wait} < ${under}` : sql``;
    return [bucket, sql<number>`sum(case when ${wait} >= ${over}${below} then 1 else 0 end)`];
  });
  const groups = await db
    .select({
      installationId: t.installationId,
      day: sql<number>`${t.completedAt} - ${t.completedAt} % ${sql.raw(String(DAY_MS))}`,
      labels: t.labels,
      runnerGroupName: t.runnerGroupName,
      jobs: sql<number>`count(*)`,
      waitMs: sql<number>`sum(${wait})`,
      runnerFailures: sql<number>`sum(${RUNNER_FAILED})`,
      ...Object.fromEntries(buckets),
    })
    .from(t)
    .where(
      and(
        gte(t.completedAt, new Date(to - REBUILD_DAYS * DAY_MS)),
        lt(t.completedAt, new Date(to)),
        isNotNull(t.queuedAt),
        RAN,
      ),
    )
    .groupBy(sql`1, 2, 3, 4`);
  const rows = new Map<string, typeof table.$inferInsert & Record<Counter, number>>();
  for (const group of groups) {
    const runner = hostedRunner(group.labels, group.runnerGroupName);
    if (!runner) continue;
    const key = {
      day: new Date(group.day),
      ...waitKey(runner),
      installationId: group.installationId,
    };
    const id = Object.values(key).join(":");
    const row =
      rows.get(id) ??
      ({ ...key, ...Object.fromEntries(COUNTERS.map((c) => [c, 0])) } as typeof table.$inferInsert &
        Record<Counter, number>);
    for (const counter of COUNTERS)
      row[counter] += Number((group as Record<string, unknown>)[counter]);
    rows.set(id, row);
  }
  const excluded = (counter: Counter) => sql.raw(`excluded.${table[counter].name}`);
  const [first, ...rest] = [...rows.values()].map((row) =>
    db
      .insert(table)
      .values(row)
      .onConflictDoUpdate({
        target: [table.day, table.provider, table.platform, table.vcpus, table.installationId],
        set: Object.fromEntries(COUNTERS.map((counter) => [counter, excluded(counter)])),
        setWhere: sql.join(
          COUNTERS.map((counter) => sql`${table[counter]} <> ${excluded(counter)}`),
          sql` or `,
        ),
      }),
  );
  if (first) await db.batch([first, ...rest]);
}

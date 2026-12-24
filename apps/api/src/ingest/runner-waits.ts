/**
 * How long jobs waited for a hosted runner, kept per UTC day in runner_wait_day so a public
 * comparison of runners (#492) can later report each runner's median wait and the share of jobs
 * started within a minute, over any range and long after job_timing drops single jobs.
 *
 * Once a day the 15-minute cron rebuilds the last three UTC days from job_timing's finished jobs, one
 * day per run (runnerWaitsDay), so the rollup costs a write per runner and day rather than per job.
 * Only GitHub-hosted runners and hosted providers count: a runner is kept as its provider, platform and
 * vCPUs, never its label, since labels can carry names people chose (Namespace profiles, larger
 * runners) or run ids (RunsOn). Self-hosted runners and machines aren't counted.
 */
import { environmentFor, environmentProvider } from "../reports/environments.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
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

// The UTC hour runner waits are rebuilt in: early, once yesterday's late jobs are in.
const REBUILD_HOUR = 1;
const QUARTER_HOUR_MS = 15 * 60_000;

/**
 * The UTC day a 15-minute cron run at `at` rebuilds, or null for none: yesterday at 01:15, then the
 * two before it at 01:30 and 01:45, in case an earlier run failed. A day is tens of thousands of
 * jobs, so each gets a run of its own, and none shares 01:00 with the hourly cron's work: D1 turns
 * everyone's queries away when too much lands within a few seconds.
 */
export function runnerWaitsDay(at: Date) {
  const daysBack = Math.floor((at.getTime() % HOUR_MS) / QUARTER_HOUR_MS);
  if (at.getUTCHours() !== REBUILD_HOUR || daysBack === 0) return null;
  return utcDay(at.getTime()) - daysBack * DAY_MS;
}

// The counters a rebuild sets, and the columns they live in.
const COUNTERS = [
  "jobs",
  "waitMs",
  "runnerFailures",
  ...BUCKETS.map(([bucket]) => bucket),
] as const;
type Counter = (typeof COUNTERS)[number];

/**
 * Rebuilds runner_wait_day for the UTC day starting at `day` from job_timing. A job counts when a
 * hosted runner took it (picks and skipped jobs left out). Jobs are summed per label set in SQL, an
 * hour at a time: D1 runs one query at a time, and a whole day in one held up every other query for
 * seconds. Rows that didn't change aren't written.
 */
export async function rebuildRunnerWaits(db: Db, day: number) {
  const t = schema.jobTiming;
  // Each bucket's jobs: those that waited under its limit and at least the one before it.
  const wait = sql`max(0, ${WAIT_MS})`;
  const buckets = BUCKETS.map(([bucket, under], index) => {
    const over = index ? BUCKETS[index - 1][1] : 0;
    const below = Number.isFinite(under) ? sql` and ${wait} < ${under}` : sql``;
    return [bucket, sql<number>`sum(case when ${wait} >= ${over}${below} then 1 else 0 end)`];
  });
  const rows = new Map<string, typeof table.$inferInsert & Record<Counter, number>>();
  for (let hour = day; hour < day + DAY_MS; hour += HOUR_MS) {
    const groups = await db
      .select({
        installationId: t.installationId,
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
          gte(t.completedAt, new Date(hour)),
          lt(t.completedAt, new Date(hour + HOUR_MS)),
          isNotNull(t.queuedAt),
          RAN,
        ),
      )
      .groupBy(t.installationId, t.labels, t.runnerGroupName);
    for (const group of groups) {
      const runner = hostedRunner(group.labels, group.runnerGroupName);
      if (!runner) continue;
      const key = {
        day: new Date(day),
        ...waitKey(runner),
        installationId: group.installationId,
      };
      const id = Object.values(key).join(":");
      const row =
        rows.get(id) ??
        ({
          ...key,
          ...Object.fromEntries(COUNTERS.map((c) => [c, 0])),
        } as typeof table.$inferInsert & Record<Counter, number>);
      for (const counter of COUNTERS)
        row[counter] += Number((group as Record<string, unknown>)[counter]);
      rows.set(id, row);
    }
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

/**
 * Sends what RelayRunner routed to PostHog as `routed_usage` events, read from the job rollup's
 * routed rows (job_rollup_hour with a step and ran, src/ingest/job-rollup.ts): one event per
 * workspace, UTC hour, runner order step and runner size, carrying the hour's jobs, minutes, waits
 * and costs. PostHog charts routed minutes by summing a property instead of counting an event per
 * job: about 1.7K events a day at December 2026 volume.
 *
 * Each installation's job_rollup_state.usage_sent_through marks how far it was sent. The hourly
 * cron sends the hours after it that the rollup won't build again on its next run (built_through,
 * less ROLLUP_REBUILD_HOURS), at most MAX_HOURS per installation and run, so a new installation's
 * backfill goes out over a few hours. A dirty day built again after it was sent isn't sent again:
 * PostHog's numbers are what the rollup held a few hours after the hour, and costs made final
 * later only show in the rollup. Each event's uuid comes from its key, so a resend carries the
 * same id.
 *
 * Our own and test workspaces move their mark without sending. Does nothing without POSTHOG_TOKEN,
 * leaving marks where they are, nor before the rollup's migrations ran.
 */
import { and, eq, gte, lt, ne, type SQL, sql } from "drizzle-orm";
import { type Db, createDb, isMissingColumn, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { oldestRollupDay, ROLLUP_REBUILD_HOURS } from "../ingest/job-rollup-dirty.ts";
import { hostedRunner, waitKey } from "../ingest/runner-waits.ts";
import { log } from "../log.ts";
import { HOUR_MS } from "../time.ts";
import { loadExclusions } from "./operator-pings.ts";
import { base, postBatch, type ProductEvent, workspaceActor } from "./product-events.ts";
import { parseGithubIds } from "./test-accounts.ts";

const hourly = schema.jobRollupHour;
const state = schema.jobRollupState;
// Hours sent per installation and run, at most.
const MAX_HOURS = 7 * 24;
// Events per PostHog request.
const CHUNK = 1_000;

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

interface UsageKey {
  workspaceId: string;
  hour: number;
  step: string;
  platform: string;
  vcpus: number;
}
type UsageRow = UsageKey & Counts;

/** A routed job's runner size: runner_wait_day's platform and vCPUs, else other and 0. */
function runnerSize(labels: string[], runnerGroupName: string) {
  const runner = hostedRunner(labels, runnerGroupName || null);
  return runner ? waitKey(runner) : { platform: "other", vcpus: 0 };
}

/** A UUID fixed by the row's key, shaped as a version 5 UUID. */
async function usageEventUuid(key: UsageKey) {
  const name = `routed_usage:${key.workspaceId}:${key.hour}:${key.step}:${key.platform}:${key.vcpus}`;
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

/** The `routed_usage` event for a workspace's hour on one step and runner size. */
async function usageEvent(row: UsageRow): Promise<ProductEvent> {
  return {
    event: "routed_usage",
    uuid: await usageEventUuid(row),
    distinct_id: workspaceActor(row.workspaceId),
    timestamp: new Date(row.hour).toISOString(),
    properties: {
      ...base(row.workspaceId),
      step: row.step,
      platform: row.platform,
      vcpus: row.vcpus,
      jobs: row.jobs,
      succeeded: row.succeeded,
      failed: row.failed,
      cancelled: row.cancelled,
      // How long the jobs ran. rounded_minutes rounds each job up to a whole minute (at least
      // one), as GitHub counts; providers that bill per second count minutes.
      minutes: round(row.runMs / 60_000),
      rounded_minutes: row.roundedMinutes,
      wait_seconds: round(row.waitMs / 1_000),
      waited_jobs: row.waitedJobs,
      cost_usd: round(row.costMicros / 1e6, 6),
      included_usd: round(row.includedMicros / 1e6, 6),
      costed_jobs: row.costedJobs,
      estimated_jobs: row.estimatedJobs,
    },
  };
}

/** The workspace's routed rows of job_rollup_hour in [from, to), summed per hour, step and size. */
async function routedUsageRows(
  db: Db,
  installationId: number,
  workspaceId: string,
  from: number,
  to: number,
): Promise<UsageRow[]> {
  const sums = Object.fromEntries(
    COUNTERS.map((counter) => [counter, sql<number>`sum(${hourly[counter]})`]),
  ) as Record<Counter, SQL<number>>;
  const groups = await db
    .select({
      hour: sql<number>`${hourly.hour}`,
      step: hourly.step,
      // One of the runner's jobs' labels: every row of a runner has the same environment.
      labels: sql<string>`min(${hourly.labels})`,
      runnerGroupName: sql<string>`min(${hourly.runnerGroupName})`,
      ...sums,
    })
    .from(hourly)
    .where(
      and(
        eq(hourly.installationId, installationId),
        gte(hourly.hour, new Date(from)),
        lt(hourly.hour, new Date(to)),
        ne(hourly.step, ""),
        eq(hourly.ran, 1),
      ),
    )
    .groupBy(hourly.hour, hourly.step, hourly.runner);
  const rows = new Map<string, UsageRow>();
  for (const group of groups) {
    const key: UsageKey = {
      workspaceId,
      hour: Number(group.hour),
      step: group.step,
      ...runnerSize(JSON.parse(group.labels) as string[], group.runnerGroupName),
    };
    const id = JSON.stringify(Object.values(key));
    const row =
      rows.get(id) ?? ({ ...key, ...Object.fromEntries(COUNTERS.map((c) => [c, 0])) } as UsageRow);
    for (const counter of COUNTERS) row[counter] += Number(group[counter] ?? 0);
    rows.set(id, row);
  }
  return [...rows.values()].toSorted((a, b) => a.hour - b.hour);
}

/**
 * The hourly cron's entry: sends each installation's settled, unsent hours and moves its mark.
 * Returns the events sent. A failed send is logged and moves no mark, so the next run sends again.
 */
export async function sendRoutedUsage(
  env: Env,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const token = env.POSTHOG_TOKEN;
  if (!token) return 0;
  const db = createDb(env.DB);
  let states;
  try {
    states = await db
      .select({
        installationId: state.installationId,
        builtThrough: sql<number>`${state.builtThrough}`,
        sentThrough: sql<number | null>`${state.usageSentThrough}`,
        workspaceId: schema.workspace.id,
      })
      .from(state)
      .leftJoin(schema.workspace, eq(schema.workspace.installationId, state.installationId));
  } catch (error) {
    if (isMissingTable(error) || isMissingColumn(error)) return 0;
    throw error;
  }
  const { ours } = await loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS));
  const events: ProductEvent[] = [];
  const marks: { installationId: number; to: number }[] = [];
  for (const row of states) {
    const settled =
      Math.floor(Number(row.builtThrough) / HOUR_MS) * HOUR_MS - ROLLUP_REBUILD_HOURS * HOUR_MS;
    // A first send starts at the oldest day the rollup builds.
    const from = Number(row.sentThrough ?? oldestRollupDay(at.getTime()));
    const to = Math.min(settled, from + MAX_HOURS * HOUR_MS);
    if (to <= from) continue;
    marks.push({ installationId: row.installationId, to });
    if (!row.workspaceId || ours.has(row.workspaceId)) continue;
    const rows = await routedUsageRows(db, row.installationId, row.workspaceId, from, to);
    events.push(...(await Promise.all(rows.map(usageEvent))));
  }
  try {
    for (let start = 0; start < events.length; start += CHUNK)
      await postBatch(token, events.slice(start, start + CHUNK), fetcher);
  } catch (error) {
    log.error("operator.routed_usage_not_sent", "routed usage not sent to PostHog", {
      events: events.length,
      error,
    });
    return 0;
  }
  const [first, ...rest] = marks.map((mark) =>
    db
      .update(state)
      .set({ usageSentThrough: new Date(mark.to) })
      .where(eq(state.installationId, mark.installationId)),
  );
  if (first) await db.batch([first, ...rest]);
  return events.length;
}

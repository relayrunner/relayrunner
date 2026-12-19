/**
 * Sends routed_usage_hour (src/ingest/routed-usage.ts) to PostHog as `routed_usage` events: one
 * per workspace, hour, runner order step and runner size, carrying the hour's jobs, minutes, waits
 * and costs, so PostHog charts routed minutes by summing a property instead of counting an event
 * per job. About 1.7K events a day at December 2026 volume.
 *
 * The hourly cron sends the rows that weren't sent yet, oldest first, once their hour is past the
 * hourly rebuild (REBUILD_HOURS), and stamps them sent_at. Rows added for older hours, such as a
 * backfill, go out the same way, up to SEND_LIMIT a run. A row the daily rebuild changes after it
 * was sent isn't sent again: PostHog's numbers are what the rollup held a few hours after the hour,
 * and costs made final days later only show in the rollup. Each event's uuid comes from its row, so
 * a resend carries the same id.
 *
 * Our own and test workspaces are stamped without being sent, as are rows whose workspace is gone.
 * Does nothing without POSTHOG_TOKEN, leaving rows unsent until it's set.
 */
import { and, asc, eq, getTableColumns, gte, isNull, lt, lte, sql } from "drizzle-orm";
import { type Db, createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { REBUILD_HOURS } from "../ingest/routed-usage.ts";
import { log } from "../log.ts";
import { HOUR_MS } from "../time.ts";
import { loadExclusions } from "./operator-pings.ts";
import { base, postBatch, type ProductEvent, workspaceActor } from "./product-events.ts";
import { parseGithubIds } from "./test-accounts.ts";

const table = schema.routedUsageHour;
// Rows sent per run, at most; always whole hours, and at least one hour.
const SEND_LIMIT = 5_000;
// Events per PostHog request.
const CHUNK = 1_000;

type Row = typeof table.$inferSelect & { workspaceId: string | null };

/** A UUID fixed by the row's key, shaped as a version 5 UUID. */
export async function usageEventUuid(row: Row) {
  const key = `routed_usage:${row.installationId}:${row.hour.getTime()}:${row.step}:${row.platform}:${row.vcpus}`;
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

/** The `routed_usage` event for a row of a workspace's hour. */
export async function usageEvent(row: Row & { workspaceId: string }): Promise<ProductEvent> {
  return {
    event: "routed_usage",
    uuid: await usageEventUuid(row),
    distinct_id: workspaceActor(row.workspaceId),
    timestamp: row.hour.toISOString(),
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

/** The unsent hours to send this run: oldest first, whole hours, up to SEND_LIMIT rows. */
async function hoursToSend(db: Db, before: number) {
  const hours = await db
    .select({ hour: sql<number>`${table.hour}`, rows: sql<number>`count(*)` })
    .from(table)
    .where(and(isNull(table.sentAt), lt(table.hour, new Date(before))))
    .groupBy(table.hour)
    .orderBy(asc(table.hour))
    .limit(500);
  let rows = 0;
  let last: number | null = null;
  for (const hour of hours) {
    if (last !== null && rows + Number(hour.rows) > SEND_LIMIT) break;
    rows += Number(hour.rows);
    last = Number(hour.hour);
  }
  return last === null ? null : { first: Number(hours[0]!.hour), last };
}

/**
 * The hourly cron's entry, after refreshRoutedUsage: sends unsent rows whose hour is past the
 * hourly rebuild and stamps them. Returns the events sent. A failed send is logged and left unsent
 * for the next run.
 */
export async function sendRoutedUsage(
  env: Env,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const token = env.POSTHOG_TOKEN;
  if (!token) return 0;
  const db = createDb(env.DB);
  const settled = Math.floor(at.getTime() / HOUR_MS) * HOUR_MS - REBUILD_HOURS * HOUR_MS;
  const range = await hoursToSend(db, settled);
  if (!range) return 0;
  const inRange = and(
    isNull(table.sentAt),
    gte(table.hour, new Date(range.first)),
    lte(table.hour, new Date(range.last)),
  );
  const [rows, { ours }] = await Promise.all([
    db
      .select({ ...getTableColumns(table), workspaceId: schema.workspace.id })
      .from(table)
      .leftJoin(schema.workspace, eq(schema.workspace.installationId, table.installationId))
      .where(inRange),
    loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS)),
  ]);
  const events = await Promise.all(
    rows
      .filter((row): row is Row & { workspaceId: string } =>
        Boolean(row.workspaceId && !ours.has(row.workspaceId)),
      )
      .map(usageEvent),
  );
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
  await db.update(table).set({ sentAt: at }).where(inRange);
  return events.length;
}

// Keeps the history database's rows the same as D1's (docs/history-database.md): the consumer of the
// history-copy queue, and the hourly cron's cleanup and comparison.
import { ActivityEvent } from "@relayrunner/activity";
import {
  and,
  eq,
  getTableColumns,
  getTableName,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { createDb, createReplicaDb, type Db, schema as d1Schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { UNFINISHED_RETENTION_DAYS } from "../ingest/job-timings.ts";
import { log } from "../log.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { DAY_MS, HOUR_MS, JOB_TIMING_RETENTION_DAYS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import type { ChangedRows, HistoryMessage } from "./copy-queue.ts";
import { type HistoryDb, withHistoryDb } from "./index.ts";
import * as history from "./schema.ts";

type Transaction = Parameters<Parameters<HistoryDb["transaction"]>[0]>[0];
type Key = number | number[];

const MOVED = sql`sum(updated_at - created_at)`;
const EVENT_TYPES = ActivityEvent.options.map((option) => option.shape.type.value);

/**
 * The tables that are copied, each after any it points at. `namedBy` is where a message lists its
 * rows. `compare` is what the hourly comparison reads: a time with an index in both databases, what
 * else the index needs, and a sum that shows a change that wasn't copied. A relay never changes and
 * goes with its decision, so it isn't compared.
 */
const COPIED: {
  table: keyof typeof history;
  key: string[];
  namedBy: keyof ChangedRows;
  compare?: { time: string; where?: SQL; changes?: SQL };
}[] = [
  {
    table: "workflowJob",
    key: ["id"],
    namedBy: "workflowJob",
    // Noting a job's machine leaves its updated_at alone.
    compare: {
      time: "github_created_at",
      where: sql`and kind in ('pick', 'job')`,
      changes: sql`${MOVED} + count(machine_id)`,
    },
  },
  {
    table: "jobTiming",
    key: ["id"],
    namedBy: "jobTiming",
    compare: { time: "completed_at", changes: MOVED },
  },
  {
    table: "workflowRun",
    key: ["id", "runAttempt"],
    namedBy: "workflowRun",
    compare: { time: "github_updated_at", changes: MOVED },
  },
  {
    table: "routeDecision",
    key: ["id"],
    namedBy: "routeDecision",
    compare: { time: "created_at" },
  },
  { table: "routeDecisionRelay", key: ["decisionId"], namedBy: "routeDecision" },
  {
    table: "activityEvent",
    key: ["id"],
    namedBy: "activityEvent",
    compare: {
      time: "occurred_at",
      // Written out, since D1 takes at most 100 bound values. They're our own fixed names.
      where: sql.raw(`and type in (${EVENT_TYPES.map((type) => `'${type}'`).join()})`),
      changes: sql`count(machine_id) + count(actor_user_id)`,
    },
  },
];

/** The history-copy consumer's max_retries in wrangler.jsonc: about a day of 15-minute retries. */
export const MAX_COPY_RETRIES = 100;

// Any number, as long as everything that copies rows takes the same lock.
const COPY_LOCK = 1388;
// Rows per read and write. The widest table has under 30 columns, and Postgres takes 65,535 values.
const ROWS_AT_ONCE = 200;

/**
 * Handles a batch from the history-copy queue. Never throws. The batch is one transaction. While
 * the history database is down every message waits and retries, for about a day.
 */
export async function handleHistoryCopyBatch(
  batch: Pick<MessageBatch<HistoryMessage>, "messages">,
  env: Env,
) {
  const started = Date.now();
  const { messages } = batch;
  try {
    const rows = await copyMessages(
      env,
      messages.map((message) => message.body),
    );
    for (const message of messages) message.ack();
    log.info("history.copied", "copied changes to the history database", {
      messages: messages.length,
      ...rows,
      lagMs: started - Math.min(...messages.map((message) => message.timestamp.getTime())),
      durationMs: Date.now() - started,
    });
  } catch (error) {
    // One row Postgres won't take mustn't hold up the rest, so each half goes on its own.
    if (messages.length > 1 && isRefusedRow(error)) {
      const half = Math.ceil(messages.length / 2);
      await handleHistoryCopyBatch({ messages: messages.slice(0, half) }, env);
      await handleHistoryCopyBatch({ messages: messages.slice(half) }, env);
      return;
    }
    const attempts = Math.max(...messages.map((message) => message.attempts));
    log.warn("history.copy_failed", "copy to the history database failed; retrying", {
      messages: messages.length,
      attempts,
      error,
    });
    for (const message of messages) {
      if (message.attempts > MAX_COPY_RETRIES)
        log.error("history.copy_dropped", "copy to the history database gave up", {
          message: message.body,
          error,
        });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** Whether Postgres turned down a value (SQLSTATE class 22) or a constraint did (class 23). */
function isRefusedRow(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  return (typeof code === "string" && /^2[23]/.test(code)) || isRefusedRow(error.cause);
}

/** Makes the rows the messages name the same as in D1. Returns how many were saved and deleted. */
async function copyMessages(env: Env, messages: HistoryMessage[]) {
  const db = createDb(env.DB);
  return withHistoryDb(env.HISTORY!, (connection) =>
    connection.transaction(async (tx) => {
      // D1 is read only once this holds the lock, so whichever copy commits last read D1 last, and
      // an older read never overwrites a newer one.
      await tx.execute(sql`select pg_advisory_xact_lock(${COPY_LOCK})`);
      const changed: ChangedRows[] = [];
      for (const message of messages) {
        if (message.kind === "rows") changed.push(message.rows);
        else if (message.kind === "installations_deleted") await deleteInstallations(tx, message);
        else changed.push(await forgetUser(tx, message));
      }
      return copyRows(db, tx, changed);
    }),
  );
}

async function copyRows(db: Db, tx: Transaction, changed: ChangedRows[]) {
  const total = { saved: 0, deleted: 0 };
  for (const { table, key, namedBy } of COPIED) {
    const keys = changed.flatMap((rows): Key[] => rows[namedBy] ?? []);
    const copied = await copyTable(db, tx, d1Schema[table], history[table], key, keys);
    total.saved += copied.saved;
    total.deleted += copied.deleted;
  }
  return total;
}

/** Saves the rows with these keys as D1 has them now, and deletes the ones it no longer has. */
async function copyTable(
  db: Db,
  tx: Transaction,
  from: SQLiteTable,
  to: PgTable,
  keyNames: string[],
  keys: Key[],
) {
  const fromColumns: Record<string, SQLiteColumn> = getTableColumns(from);
  const toColumns: Record<string, PgColumn> = getTableColumns(to);
  const update = Object.fromEntries(
    Object.entries(toColumns)
      .filter(([name]) => !keyNames.includes(name))
      .map(([name, column]) => [name, sql`excluded.${sql.identifier(column.name)}`]),
  );
  // A job's messages often share a batch, so its row is read once.
  const wanted = [...new Set(keys.map((key) => JSON.stringify([key].flat())))];
  let saved = 0;
  let deleted = 0;
  for (let i = 0; i < wanted.length; i += ROWS_AT_ONCE) {
    const missing = new Set(wanted.slice(i, i + ROWS_AT_ONCE));
    // The cross join keeps SQLite looking each key up instead of reading the table.
    const rows: Record<string, unknown>[] = await db
      .select(fromColumns)
      .from(sql`json_each(${`[${[...missing].join()}]`}) as changed`)
      .crossJoin(from)
      .where(
        and(
          ...keyNames.map(
            (name, at) => sql`${fromColumns[name]} = changed.value ->> ${sql.raw(String(at))}`,
          ),
        ),
      );
    for (const row of rows) missing.delete(JSON.stringify(keyNames.map((name) => row[name])));
    // Deleted first: a unique key can have moved from a deleted row to a new one.
    if (missing.size) {
      const gone = [...missing].map((key) => JSON.parse(key) as number[]);
      const result = await tx
        .delete(to)
        .where(
          or(...gone.map((key) => and(...key.map((v, at) => eq(toColumns[keyNames[at]!]!, v))))),
        );
      deleted += result.rowCount ?? 0;
    }
    if (rows.length)
      await tx
        .insert(to)
        .values(rows)
        .onConflictDoUpdate({ target: keyNames.map((name) => toColumns[name]!), set: update });
    saved += rows.length;
  }
  return { saved, deleted };
}

// D1's foreign keys take an installation's rows with it. Rows made since then stay: an installation
// an operator deleted here but not on GitHub comes back under the same id.
async function deleteInstallations(
  tx: Transaction,
  gone: Extract<HistoryMessage, { kind: "installations_deleted" }>,
) {
  for (const table of [history.workflowJob, history.jobTiming, history.workflowRun])
    await tx
      .delete(table)
      .where(
        and(
          inArray(table.installationId, gone.installationIds),
          lte(table.createdAt, new Date(gone.at)),
        ),
      );
  // A workspace's id is never used again.
  for (const table of [history.routeDecision, history.activityEvent])
    await tx.delete(table).where(inArray(table.workspaceId, gone.workspaceIds));
}

// What removeUser and D1's foreign keys do to the rows that stay when a user is deleted. Returns
// the user's own events, which are copied again without their name.
async function forgetUser(
  tx: Transaction,
  gone: Extract<HistoryMessage, { kind: "user_deleted" }>,
): Promise<ChangedRows> {
  for (const table of [history.workflowJob, history.activityEvent])
    await tx
      .update(table)
      .set({ machineId: null })
      .where(inArray(table.machineId, gone.machineIds));
  const events = await tx
    .select({ id: history.activityEvent.id })
    .from(history.activityEvent)
    .where(eq(history.activityEvent.actorUserId, gone.userId));
  return { activityEvent: events.map((event) => event.id) };
}

/**
 * The hourly cron's work on the history database: drops the rows D1 no longer keeps either, then
 * checks that an hour of each table is the same in both.
 */
export async function tidyHistory(env: Env, now = Date.now()) {
  await withHistoryDb(env.HISTORY!, async (db) => {
    const purged = await purgeOldHistory(db, now);
    if (purged) log.info("history.purged", "old history dropped", { rows: purged });
    // The hour before the last whole one, so what it holds has settled and been copied.
    const end = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
    await compareHistory(createReplicaDb(env.DB), db, end - HOUR_MS, end);
  });
}

/** Drops what purgeOldJobTimings, purgeOldWorkflowRuns and purgeOldActivity drop from D1. */
async function purgeOldHistory(db: HistoryDb, now: number) {
  const { workflowJob, workflowRun, jobTiming, routeDecision, activityEvent } = history;
  const daysAgo = (days: number) => new Date(now - days * DAY_MS);
  const retained = daysAgo(JOB_TIMING_RETENTION_DAYS);
  // As purgeOldActivity: each workspace's first machine event and first run on a machine stay, and
  // events are numbered in order, so the oldest one kept bounds the rest without reading them all.
  const firstKept = db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(gte(activityEvent.occurredAt, retained))
    .orderBy(activityEvent.id)
    .limit(1);
  const results = [
    await db
      .delete(jobTiming)
      .where(lt(jobTiming.completedAt, new Date(utcDay(daysAgo(RAW_RETENTION_DAYS).getTime())))),
    await db
      .delete(jobTiming)
      .where(
        and(
          isNull(jobTiming.completedAt),
          lt(jobTiming.createdAt, daysAgo(UNFINISHED_RETENTION_DAYS)),
        ),
      ),
    await db
      .delete(workflowRun)
      .where(lt(workflowRun.githubUpdatedAt, daysAgo(RAW_RETENTION_DAYS))),
    await db.delete(workflowJob).where(lt(workflowJob.githubCreatedAt, retained)),
    await db.delete(activityEvent).where(
      and(
        sql`${activityEvent.id} < (${firstKept})`,
        notInArray(
          activityEvent.id,
          db
            .select({ id: sql`min(${activityEvent.id})` })
            .from(activityEvent)
            .where(
              and(
                inArray(activityEvent.type, ["machine.enrolled", "machine.connected"]),
                lt(activityEvent.occurredAt, retained),
              ),
            )
            .groupBy(activityEvent.workspaceId),
        ),
      ),
    ),
    await db.delete(routeDecision).where(
      and(
        lt(routeDecision.createdAt, retained),
        notInArray(
          routeDecision.id,
          db
            .select({ id: sql`min(${routeDecision.id})` })
            .from(routeDecision)
            .where(and(eq(routeDecision.step, "machine"), lt(routeDecision.createdAt, retained)))
            .groupBy(routeDecision.workspaceId),
        ),
      ),
    ),
  ];
  return results.reduce((total, result) => total + (result.rowCount ?? 0), 0);
}

/**
 * Counts each table's rows from `start` to `end` (Unix milliseconds) in both databases, and logs
 * the tables that differ. The sums catch a row that's missing from one side while another is extra,
 * and a row whose last change wasn't copied. Each reads an index's range, in D1 too.
 */
export async function compareHistory(db: Db, historyDb: HistoryDb, start: number, end: number) {
  const differ: Record<string, { d1: number[]; history: number[] }> = {};
  const rows: Record<string, number> = {};
  for (const { table, compare } of COPIED) {
    if (!compare) continue;
    const name = getTableName(history[table]);
    // Columns by name, since the two databases' tables share their names.
    const time = sql.identifier(compare.time);
    const query = sql`select count(*) as total, coalesce(sum(id), 0) as ids,
        coalesce(${compare.changes ?? sql`0`}, 0) as changes
      from ${sql.identifier(name)}
      where ${time} >= ${start} and ${time} < ${end} ${compare.where}`;
    const numbers = (row: Record<string, unknown> | undefined) =>
      ["total", "ids", "changes"].map((key) => Number(row?.[key]));
    const inD1 = numbers((await db.all<Record<string, unknown>>(query))[0]);
    const inHistory = numbers((await historyDb.execute(query)).rows[0]);
    rows[name] = inD1[0]!;
    if (inD1.join() !== inHistory.join()) differ[name] = { d1: inD1, history: inHistory };
  }
  const same = Object.keys(differ).length === 0;
  const fields = { same, from: new Date(start).toISOString(), rows, ...(!same && { differ }) };
  if (same) log.info("history.compared", "history database matches D1", fields);
  else log.warn("history.compared", "history database differs from D1", fields);
  return { same, differ };
}

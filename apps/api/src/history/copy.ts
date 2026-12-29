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
import { jsonColumn } from "../db/values.ts";
import type { Env } from "../env.ts";
import { UNFINISHED_RETENTION_DAYS } from "../ingest/job-timings.ts";
import { log } from "../log.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { DAY_MS, HOUR_MS, JOB_TIMING_RETENTION_DAYS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import {
  type ChangedRows,
  copyToHistory,
  type HistoryMessage,
  queueHistoryMessage,
} from "./copy-queue.ts";
import { type HistoryDb, withHistoryDb } from "./index.ts";
import { isRefusedRow, rootCause } from "../db/errors.ts";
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
export const COPIED: {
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
    if (isRefusedRow(error)) {
      if (messages.length > 1) {
        const half = Math.ceil(messages.length / 2);
        await handleHistoryCopyBatch({ messages: messages.slice(0, half) }, env);
        await handleHistoryCopyBatch({ messages: messages.slice(half) }, env);
        return;
      }
      if (await requeueHalves(messages[0]!, env)) return;
    }
    const attempts = Math.max(...messages.map((message) => message.attempts));
    log.warn("history.copy_failed", "copy to the history database failed; retrying", {
      messages: messages.length,
      attempts,
      error: rootCause(error),
    });
    for (const message of messages) {
      if (message.attempts > MAX_COPY_RETRIES)
        log.error("history.copy_dropped", "copy to the history database gave up", {
          message: message.body,
          error: rootCause(error),
        });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** Splits a message that names several rows into two on the queue. Answers whether it did. */
async function requeueHalves(message: Message<HistoryMessage>, env: Env) {
  if (message.body.kind !== "rows") return false;
  const halves = [{}, {}] as [ChangedRows, ChangedRows];
  const named = Object.entries(message.body.rows).flatMap(([table, keys]: [string, Key[]]) =>
    keys.map((key) => ({ table, key })),
  );
  if (named.length < 2) return false;
  for (const [i, { table, key }] of named.entries()) {
    const half = halves[i < named.length / 2 ? 0 : 1] as Record<string, Key[]>;
    (half[table] ??= []).push(key);
  }
  try {
    await env.HISTORY_COPY!.sendBatch(halves.map((rows) => ({ body: { kind: "rows", rows } })));
  } catch {
    // The whole message is tried again instead.
    return false;
  }
  message.ack();
  return true;
}

/** Makes the rows the messages name the same as in D1. Returns how many were saved and deleted. */
async function copyMessages(env: Env, messages: HistoryMessage[]) {
  const db = createDb(env.DB);
  return withHistoryDb(env.HISTORY!, async (connection) => {
    for (const message of messages)
      if (message.kind === "installations_deleted") await deleteInBatches(connection, message);
    return connection.transaction(async (tx) => {
      // D1 is read only once this holds the lock, so whichever copy commits last read D1 last, and
      // an older read never overwrites a newer one.
      await tx.execute(sql`select pg_advisory_xact_lock(${COPY_LOCK})`);
      const changed: ChangedRows[] = [];
      for (const message of messages) {
        if (message.kind === "rows") changed.push(message.rows);
        else if (message.kind === "installations_deleted") await deleteInstallations(tx, message);
        else changed.push(await forgetUsers(tx, message));
      }
      return copyRows(db, tx, changed);
    });
  });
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
            (name, at) =>
              sql`${fromColumns[name]} = ${sql.raw(jsonColumn(`changed.value ->> ${at}`, fromColumns[name]!))}`,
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

// Rows deleted per statement, so a large installation's don't reach the 30-second query timeout.
const DELETE_BATCH = 5_000;

// Most of what deleteInstallations deletes, before the transaction, so other copies don't wait for
// it and a retry goes on from there. Each `order` is the next column in the id's index, or Postgres
// may read the whole table for each batch.
async function deleteInBatches(
  db: HistoryDb,
  gone: Extract<HistoryMessage, { kind: "installations_deleted" }>,
) {
  const { workflowJob, jobTiming, workflowRun, routeDecision, activityEvent } = history;
  const deleteAll = async (table: PgTable, where: SQL | undefined, order: PgColumn) => {
    let deleted: number;
    do {
      const result = await db.execute(sql`
        delete from ${table} where ctid in (
          select ctid from ${table} where ${where} order by ${order} limit ${DELETE_BATCH})`);
      deleted = result.rowCount ?? 0;
    } while (deleted >= DELETE_BATCH);
  };
  const madeBefore = (column: PgColumn) => lte(column, new Date(gone.at));
  for (const id of gone.installationIds) {
    const jobs = and(eq(workflowJob.installationId, id), madeBefore(workflowJob.createdAt));
    await deleteAll(workflowJob, jobs, workflowJob.kind);
    const timings = and(eq(jobTiming.installationId, id), madeBefore(jobTiming.createdAt));
    await deleteAll(jobTiming, timings, jobTiming.completedAt);
    const runs = and(eq(workflowRun.installationId, id), madeBefore(workflowRun.createdAt));
    await deleteAll(workflowRun, runs, workflowRun.githubUpdatedAt);
  }
  for (const id of gone.workspaceIds) {
    await deleteAll(routeDecision, eq(routeDecision.workspaceId, id), routeDecision.createdAt);
    await deleteAll(activityEvent, eq(activityEvent.workspaceId, id), activityEvent.occurredAt);
  }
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

// What removeUser and D1's foreign keys do to the rows that stay when users are deleted. Returns
// their own events, which are copied again without their names.
async function forgetUsers(
  tx: Transaction,
  gone: Extract<HistoryMessage, { kind: "users_deleted" }>,
): Promise<ChangedRows> {
  for (const table of [history.workflowJob, history.activityEvent])
    await tx
      .update(table)
      .set({ machineId: null })
      .where(inArray(table.machineId, gone.machineIds));
  const events = await tx
    .select({ id: history.activityEvent.id })
    .from(history.activityEvent)
    .where(inArray(history.activityEvent.actorUserId, gone.userIds));
  return { activityEvent: events.map((event) => event.id) };
}

/**
 * The hourly cron's work on the history database: drops the rows D1 no longer keeps either, repeats
 * deletes that never arrived, then checks that an hour of each table is the same in both.
 */
export async function tidyHistory(env: Env, now = Date.now()) {
  await withHistoryDb(env.HISTORY!, async (db) => {
    const purged = await purgeOldHistory(db, now);
    if (purged) log.info("history.purged", "old history dropped", { rows: purged });
    await repeatLostDeletes(env, db);
    const end = settledUntil(now);
    await compareHistory(createReplicaDb(env.DB), db, end - HOUR_MS, end);
  });
}

/** An hour before the last whole one, so that what came before has settled and been copied. */
export const settledUntil = (now: number) => Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;

/**
 * Queues the deletes of installations and users again for any that left rows here but are gone from
 * D1. A message can be lost, and someone's data mustn't stay because of it.
 */
async function repeatLostDeletes(env: Env, historyDb: HistoryDb) {
  const { workflowJob, jobTiming, workflowRun, routeDecision, activityEvent } = history;
  const at = Date.now();
  const db = createDb(env.DB);
  const goneFrom = async (from: SQLiteTable & { id: SQLiteColumn }, columns: PgColumn[]) => {
    const ids = new Set<unknown>();
    for (const column of columns) for (const id of await distinct(historyDb, column)) ids.add(id);
    const id = sql.raw(jsonColumn("value", from.id));
    const rows = await db.all<{ id: unknown }>(
      sql`select ${id} as id from json_each(${JSON.stringify([...ids])})
        where ${id} not in (select ${from.id} from ${from})`,
    );
    return rows.map((row) => row.id);
  };
  const installationIds = (await goneFrom(d1Schema.githubInstallation, [
    workflowJob.installationId,
    jobTiming.installationId,
    workflowRun.installationId,
  ])) as number[];
  const workspaceIds = (await goneFrom(d1Schema.workspace, [
    routeDecision.workspaceId,
    activityEvent.workspaceId,
  ])) as string[];
  const machineIds = (await goneFrom(d1Schema.machine, [
    workflowJob.machineId,
    activityEvent.machineId,
  ])) as string[];
  const userIds = (await goneFrom(d1Schema.user, [activityEvent.actorUserId])) as string[];
  if (installationIds.length || workspaceIds.length)
    await queueHistoryMessage({ kind: "installations_deleted", installationIds, workspaceIds, at });
  if (userIds.length || machineIds.length)
    await queueHistoryMessage({ kind: "users_deleted", userIds, machineIds });
  if (installationIds.length || workspaceIds.length || userIds.length || machineIds.length)
    log.warn("history.delete_repeated", "deletes repeated in the history database", {
      installations: installationIds.length,
      workspaces: workspaceIds.length,
      users: userIds.length,
      machines: machineIds.length,
    });
}

/** A column's different values, each found by one step along an index that starts with it. */
async function distinct(db: HistoryDb, column: PgColumn) {
  const name = sql.identifier(column.name);
  const { rows } = await db.execute<{ id: unknown }>(sql`
    with recursive ids as (
      select min(${name}) as id from ${column.table}
      union all
      select (select min(${name}) from ${column.table} where ${name} > ids.id)
        from ids where ids.id is not null
    )
    select id from ids where id is not null`);
  return rows.map((row) => row.id);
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

/** A table's key columns, for a query that reads only keys, and the keys in what it finds. */
export function keyColumns({ table, key }: Pick<(typeof COPIED)[number], "table" | "key">) {
  const columns: Record<string, PgColumn> = getTableColumns(history[table]);
  const names = key.map((each) => columns[each]!.name);
  return {
    names: sql.raw(names.join()),
    keysOf: (found: Record<string, unknown>[]): Key[] =>
      found.map((row) => {
        const values = names.map((each) => Number(row[each]));
        return values.length > 1 ? values : values[0]!;
      }),
  };
}

/**
 * Counts each table's rows from `start` to `end` (Unix milliseconds) in both databases, and logs
 * the tables that differ, whose rows are then copied again. The sums catch a row that's missing from
 * one side while another is extra, and a row whose last change wasn't copied. Each reads an index's
 * range, in D1 too.
 */
export async function compareHistory(db: Db, historyDb: HistoryDb, start: number, end: number) {
  const differ: Record<string, { d1: number[]; history: number[] }> = {};
  const rows: Record<string, number> = {};
  for (const { table, key, namedBy, compare } of COPIED) {
    if (!compare) continue;
    const name = getTableName(history[table]);
    // Columns by name, since the two databases' tables share their names.
    const time = sql.identifier(compare.time);
    const hour = sql`from ${sql.identifier(name)}
      where ${time} >= ${start} and ${time} < ${end} ${compare.where}`;
    const query = sql`select count(*) as total, coalesce(sum(id), 0) as ids,
      coalesce(${compare.changes ?? sql`0`}, 0) as changes ${hour}`;
    const numbers = (row: Record<string, unknown> | undefined) =>
      ["total", "ids", "changes"].map((key) => Number(row?.[key]));
    const inD1 = numbers((await db.all<Record<string, unknown>>(query))[0]);
    const inHistory = numbers((await historyDb.execute(query)).rows[0]);
    rows[name] = inD1[0]!;
    if (inD1.join() === inHistory.join()) continue;
    differ[name] = { d1: inD1, history: inHistory };
    const { names, keysOf } = keyColumns({ table, key });
    const keys = sql`select ${names} ${hour}`;
    const named = [
      ...keysOf(await db.all(keys)),
      // Rows only the history database has are deleted by the copy.
      ...keysOf((await historyDb.execute(keys)).rows),
    ];
    copyToHistory({ [namedBy]: named });
  }
  const same = Object.keys(differ).length === 0;
  const fields = { same, from: new Date(start).toISOString(), rows, ...(!same && { differ }) };
  if (same) log.info("history.compared", "history database matches D1", fields);
  else log.warn("history.compared", "history database differs from D1", fields);
  return { same, differ };
}

// Copies the rows D1 had before each change was copied (docs/history-database.md): names them a page
// at a time on the history-copy queue, then compares everything copied. Progress is kept in
// Postgres, so it carries on after a deploy or an outage.
import { getTableName, sql } from "drizzle-orm";
import { createDb, createReplicaDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { DAY_MS, HOUR_MS, JOB_TIMING_RETENTION_DAYS, utcDay } from "../time.ts";
import { historyBackfill } from "./backfill-schema.ts";
import { type HistoryMessage, queueHistoryMessage } from "./copy-queue.ts";
import {
  COPIED,
  compareHistory,
  handleHistoryCopyBatch,
  keyColumns,
  settledUntil,
} from "./copy.ts";
import { type HistoryDb, withHistoryDb } from "./index.ts";
import { rootCause } from "../db/errors.ts";
import * as history from "./schema.ts";

/** Rows per message. Changes wait while a page is copied, well under a second. */
const PAGE = 1_000;
/** How much one message compares, small enough that D1 answers in a fraction of a second. */
const RANGE_MS = 6 * HOUR_MS;
/** How often a range that differs is copied and compared again before moving on. */
const TRIES = 3;
/** With no progress for this long, the chain of messages has broken. */
const STALLED_MS = 10 * 60_000;

/**
 * Asks for the next page. It names no rows, so a version of the Worker from before the backfill,
 * after a rollback, takes it as nothing to copy.
 */
export const BACKFILL: HistoryMessage = { kind: "rows", rows: {}, backfill: true };

// Without the tables that are copied with an earlier one, such as a decision's relay.
const TABLES = COPIED.filter(
  ({ namedBy }, i) => COPIED.findIndex((each) => each.namedBy === namedBy) === i,
);
const COMPARE = "compare";

type Table = (typeof TABLES)[number];
type Progress = typeof historyBackfill.$inferSelect;

/** The history-copy queue's consumer: copies the changes, then queues more old rows if asked. */
export async function handleHistoryBatch(
  batch: Pick<MessageBatch<HistoryMessage>, "messages">,
  env: Env,
) {
  const asksForMore = ({ body }: Message<HistoryMessage>) => "backfill" in body;
  const changes = batch.messages.filter((message) => !asksForMore(message));
  if (changes.length) await handleHistoryCopyBatch({ messages: changes }, env);
  const asked = batch.messages.filter(asksForMore);
  if (!asked.length) return;
  try {
    if (await backfillNext(env)) await env.HISTORY_COPY!.send(BACKFILL);
  } catch (error) {
    // Not retried here: the cron starts it again from where it got to.
    log.warn("history.backfill_failed", "copying old history stopped; the cron starts it again", {
      error: rootCause(error),
    });
  }
  for (const message of asked) message.ack();
}

/** The 15-minute cron's part: starts copying old rows, or starts it again if it stopped. */
export async function startBackfill(env: Env, now = Date.now()) {
  const progress = await withHistoryDb(env.HISTORY!, readProgress);
  const running = [...progress.values()].some((each) => each.updatedAt > now - STALLED_MS);
  const done = !nextTable(progress) && progress.get(COMPARE)?.done;
  if (!running && !done) await queueHistoryMessage(BACKFILL);
}

const readProgress = async (db: HistoryDb) =>
  new Map((await db.select().from(historyBackfill)).map((row) => [row.step, row]));

const nameOf = ({ table }: Table) => getTableName(history[table]);

const nextTable = (progress: Map<string, Progress>) =>
  TABLES.find((table) => !progress.get(nameOf(table))?.done);

/** Queues the next page, or compares the next range. Answers whether there's more to do. */
async function backfillNext(env: Env) {
  return withHistoryDb(env.HISTORY!, async (db) => {
    const progress = await readProgress(db);
    const table = nextTable(progress);
    if (table) {
      await queuePage(env, db, table, progress.get(nameOf(table)));
      return true;
    }
    if (progress.get(COMPARE)?.done) return false;
    const compared = await compareRange(env, db, progress.get(COMPARE));
    if (!compared.done) return true;
    const rows = TABLES.reduce((total, each) => total + progress.get(nameOf(each))!.total, 0);
    log.info("history.backfilled", "old history copied and compared", {
      rows,
      rangesDiffering: compared.total,
    });
    return false;
  });
}

async function queuePage(env: Env, historyDb: HistoryDb, table: Table, saved?: Progress) {
  const { names, keysOf } = keyColumns(table);
  const after = saved?.position ?? table.key.map(() => 0);
  // By key, not by time: every row has one, and a row made meanwhile is copied as a change anyway.
  const keys = keysOf(
    await createDb(env.DB).all(sql`
      select ${names} from ${sql.identifier(nameOf(table))}
      where (${names}) > (${sql.join(after, sql`, `)}) order by ${names} limit ${PAGE}`),
  );
  // A send that fails throws, so the page isn't skipped.
  if (keys.length) await env.HISTORY_COPY!.send({ kind: "rows", rows: { [table.namedBy]: keys } });
  await saveProgress(historyDb, {
    step: nameOf(table),
    position: [keys.at(-1) ?? after].flat(),
    total: (saved?.total ?? 0) + keys.length,
    done: keys.length < PAGE,
  });
}

/**
 * Compares the next few hours of every table, oldest first. Rows that differ are copied again, and
 * the same hours are compared again after.
 */
async function compareRange(env: Env, historyDb: HistoryDb, saved?: Progress) {
  const now = Date.now();
  // From the first whole day that neither database is about to drop, to where the hourly comparison
  // is by now.
  const oldest = utcDay(now) - (JOB_TIMING_RETENTION_DAYS - 1) * DAY_MS;
  const [start, tries] = (saved?.position ?? [oldest, 0]) as [number, number];
  const last = settledUntil(now);
  const end = Math.min(start + RANGE_MS, last);
  const { same } = await compareHistory(createReplicaDb(env.DB), historyDb, start, end);
  const again = !same && tries + 1 < TRIES;
  const progress = {
    step: COMPARE,
    position: again ? [start, tries + 1] : [end, 0],
    total: (saved?.total ?? 0) + (same || again ? 0 : 1),
    done: !again && end >= last,
  };
  await saveProgress(historyDb, progress);
  return progress;
}

async function saveProgress(db: HistoryDb, progress: Omit<Progress, "updatedAt">) {
  const values = { ...progress, updatedAt: Date.now() };
  await db
    .insert(historyBackfill)
    .values(values)
    .onConflictDoUpdate({ target: historyBackfill.step, set: values });
}

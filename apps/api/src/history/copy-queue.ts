/**
 * The history-copy queue's messages, and how the code that changes a job, run, routing decision or
 * activity event says so. A message only names rows: the consumer (copy.ts) reads them from D1 as
 * they are by then and makes the history database match, so a message can arrive late, twice or out
 * of order (docs/history-database.md).
 * Its own module so the write sites don't load the Postgres driver.
 */
import { env, waitUntil } from "cloudflare:workers";
import type { Env } from "../env.ts";
import { log } from "../log.ts";

export const HISTORY_COPY_QUEUE = "relayrunner-history-copy";

/** Rows written, changed or deleted in D1, by primary key. */
export interface ChangedRows {
  workflowJob?: number[];
  jobTiming?: number[];
  /** Each run's id and attempt. */
  workflowRun?: [number, number][];
  /** A decision's relay (route_decision_relay) goes with it. */
  routeDecision?: number[];
  activityEvent?: number[];
}

export type HistoryMessage =
  // With `backfill`, also asks for the next page of old rows (backfill.ts).
  | { kind: "rows"; rows: ChangedRows; backfill?: true }
  // Installations deleted from D1 at `at` (Unix milliseconds), with their workspaces.
  | { kind: "installations_deleted"; installationIds: number[]; workspaceIds: string[]; at: number }
  // Users deleted from D1, whose names and machines the rows that stay no longer carry.
  | { kind: "users_deleted"; userIds: string[]; machineIds: string[] };

// Keeps a message well under the queue's 128 KB.
const KEYS_PER_MESSAGE = 1_000;

/**
 * Queues rows to copy to the history database. Call it after the write to D1, never before, or the
 * copy could miss the change. Does nothing where the Worker has no history database. Never throws:
 * D1 has the row, and a copy that can't be queued mustn't fail the webhook or pick that wrote it. It
 * sends in the background, since a job's start waits behind some of these writes.
 */
export function copyToHistory(rows: ChangedRows) {
  if (!historyQueue()) return;
  const changed = Object.entries(rows).flatMap(([table, keys]: [string, unknown[]]) =>
    keys.map((key) => ({ table, key })),
  );
  for (let i = 0; i < changed.length; i += KEYS_PER_MESSAGE) {
    const byTable = Map.groupBy(changed.slice(i, i + KEYS_PER_MESSAGE), (each) => each.table);
    const part = Object.fromEntries(
      [...byTable].map(([table, each]) => [table, each.map(({ key }) => key)]),
    );
    waitUntil(queueHistoryMessage({ kind: "rows", rows: part }));
  }
}

/** Queues any message for the history database. Never throws, as copyToHistory. */
export async function queueHistoryMessage(message: HistoryMessage) {
  const queue = historyQueue();
  if (!queue) return;
  try {
    await queue.send(message);
  } catch (error) {
    log.error("history.copy_not_queued", "copy to the history database not queued", {
      message,
      error,
    });
  }
}

const historyQueue = () => ((env ?? {}) as Partial<Env>).HISTORY_COPY;

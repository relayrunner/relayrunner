/**
 * Leaves a trail for a D1 overload (docs/observability.md, "D1 overloads"). D1 runs one query at a
 * time, so one long query holds up every other until D1 turns them away. Only 5% of traces are
 * kept, and Cloudflare's query metrics seem to leave out queries that failed, so each slow or
 * turned-away query is logged here with the work that ran it. Nothing here reads or writes D1.
 */
import { waitUntil } from "cloudflare:workers";
import { log } from "../log.ts";
import { errorMessage } from "../errors.ts";
import { clip } from "../operator/feedback.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";
import { isOverloaded } from "./errors.ts";

/** From here a query is logged, counting its wait for the queries ahead of it. */
const SLOW_QUERY_MS = 1000;
/** An isolate pings operators about overloads this often at most; the ping's key does the rest. */
const PING_EVERY_MS = 10 * 60_000;
// Long enough for the overload to pass, since the ping's consumer reads D1.
const PING_DELAY_SECONDS = 60;
const MAX_SQL = 600;

let lastPingAt = -Infinity;

/** Runs a query (or a batch, named by its first statement), logging it if it's slow or turned away. */
export async function watchQuery<T>(
  sql: string,
  run: () => Promise<T>,
  { session, statements }: { session: boolean; statements?: number },
): Promise<T> {
  const startedAt = Date.now();
  const report = (result: "ok" | "overloaded" | "failed", value?: unknown, reason?: string) => {
    const durationMs = Date.now() - startedAt;
    if (result !== "overloaded" && durationMs < SLOW_QUERY_MS) return;
    log.warn("d1.slow_query", "D1 query slow or turned away", {
      result,
      // D1's own words: whether the queue was too long, or the database used too much in 10 seconds.
      reason,
      startedAt: new Date(startedAt).toISOString(),
      durationMs,
      // A read replica may have run a session's query, or the primary: D1 says which on some answers.
      session,
      servedByPrimary: servedByPrimary(value),
      statements,
      table: tableOf(sql),
      query: queryText(sql),
    });
  };
  try {
    const value = await run();
    report("ok", value);
    return value;
  } catch (error) {
    const overloaded = isOverloaded(error);
    report(overloaded ? "overloaded" : "failed", undefined, errorMessage(error));
    if (overloaded) pingOverload();
    throw error;
  }
}

// In the background, so the query's retry doesn't wait for the queue.
function pingOverload() {
  const at = Date.now();
  if (at - lastPingAt < PING_EVERY_MS) return;
  lastPingAt = at;
  waitUntil(
    enqueueOperatorPing({ kind: "d1_overload", at }, PING_DELAY_SECONDS).then((queued) => {
      // The next one turned away tries again.
      if (!queued) lastPingAt = -Infinity;
    }),
  );
}

// `raw`, which Drizzle uses for most reads, answers without D1's meta.
function servedByPrimary(value: unknown) {
  const answer = (Array.isArray(value) ? value[0] : value) as Partial<D1Result> | null | undefined;
  return answer?.meta?.served_by_primary;
}

/** The first table a query names. */
export const tableOf = (sql: string) => /\b(?:from|into|update)\s+"?(\w+)/i.exec(sql)?.[1];

// The SQL on one line. Values are bound, so it holds only placeholders, and a long list of them is
// shortened.
function queryText(sql: string) {
  return clip(
    sql
      .replace(/\s+/g, " ")
      .replace(/\?(?:, \?)+/g, "?, …")
      .trim(),
    MAX_SQL,
  );
}

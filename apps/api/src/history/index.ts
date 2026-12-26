import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, types } from "pg";
import { log } from "../log.ts";
import * as schema from "./schema.ts";

/** How long to wait for a connection, and for one query, before giving up. */
const CONNECT_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 30_000;

// pg gives a bigint as a string. Every bigint here is an id, a time or a cost, all well inside
// what a JavaScript number holds exactly, so raw SQL gets a number back like it does from D1. Set
// for all of pg, since Drizzle ignores a client's own parsers.
types.setTypeParser(types.builtins.INT8, Number);
// Postgres adds bigints up as a numeric. No column is one.
types.setTypeParser(types.builtins.NUMERIC, Number);

/**
 * Runs `work` on a connection to the history database (docs/history-database.md), and closes the
 * connection after. Hyperdrive keeps the real connections open between calls, so opening one here
 * is cheap. A Worker can't share a connection between requests, so don't keep `db` past `work`.
 */
export async function withHistoryDb<T>(
  hyperdrive: Pick<Hyperdrive, "connectionString">,
  work: (db: HistoryDb) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: hyperdrive.connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // A connection that drops between queries would otherwise be an uncaught error. The next query
  // on it fails, which is the error the caller sees. Workers also report the close below as one.
  let closing = false;
  client.on("error", (error) => {
    if (!closing)
      log.warn("history.connection_lost", "history database connection dropped", { error });
  });
  try {
    await client.connect();
    return await work(connect(client));
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

const connect = (client: Client) => drizzle(client, { schema });
export type HistoryDb = ReturnType<typeof connect>;

// The database's own error. Drizzle's, around it, holds every value in the query, and people's
// names and emails don't belong in the logs.
export function rootCause(error: unknown): unknown {
  return error instanceof Error && error.cause ? rootCause(error.cause) : error;
}

/**
 * Whether the error is about a row and not the connection: a value Postgres can't hold (SQLSTATE
 * class 22), a constraint (23), a limit such as an index entry's size (54), or JSON in D1 that
 * doesn't parse.
 */
export function isRefusedRow(error: unknown) {
  const cause = rootCause(error);
  const { code } = (cause ?? {}) as { code?: unknown };
  return cause instanceof SyntaxError || (typeof code === "string" && /^(22|23|54)/.test(code));
}

/** The 15-minute cron's check that the history database answers and has its tables. */
export async function checkHistoryDb(hyperdrive: Pick<Hyperdrive, "connectionString">) {
  const started = Date.now();
  await withHistoryDb(hyperdrive, async (db) => {
    const connectMs = Date.now() - started;
    await db.execute(sql`select 1 from ${schema.jobTiming} limit 1`);
    const queryMs = Date.now() - started - connectMs;
    log.info("history.checked", "history database answered", { connectMs, queryMs });
  });
}

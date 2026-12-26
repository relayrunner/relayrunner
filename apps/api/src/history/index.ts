import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { withPgClient } from "../db/pg-client.ts";
import { log } from "../log.ts";
import * as schema from "./schema.ts";

/**
 * Runs `work` on a connection to the history database (docs/history-database.md). Don't keep `db`
 * past `work`.
 */
export async function withHistoryDb<T>(
  hyperdrive: Pick<Hyperdrive, "connectionString">,
  work: (db: HistoryDb) => Promise<T>,
): Promise<T> {
  const onLost = (error: Error) =>
    log.warn("history.connection_lost", "history database connection dropped", { error });
  return withPgClient(hyperdrive, onLost, (client) => work(connect(client)));
}

const connect = (client: Client) => drizzle(client, { schema });
export type HistoryDb = ReturnType<typeof connect>;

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

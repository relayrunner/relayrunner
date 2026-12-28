import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { applyHistoryMigrations } from "../scripts/history-migrations.ts";
import * as d1Schema from "./db/schema.ts";
import * as schema from "./history/schema.ts";

/** The history database's tables. */
export const historyTables = Object.values(schema).filter((value) => is(value, PgTable));

const d1Tables = new Map(
  Object.values(d1Schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => [getTableName(table) as string, table]),
);

/** The D1 table a history table is a copy of. */
export const d1TableOf = (table: PgTable) => d1Tables.get(getTableName(table))!;

/**
 * A history database for tests: Postgres compiled to WebAssembly, in this process, answering on a
 * local port, so the app reaches it with the same driver as Hyperdrive. Setting one up takes a
 * second or two, so each worker does it once and starts the rest from a copy, which still takes a
 * few hundred milliseconds: share one across a file's tests. It takes one connection at a time.
 */
export async function createTestHistory({ migrated = true } = {}) {
  const loadDataDir = migrated ? await (migratedDir ??= dumpMigrated()) : undefined;
  const postgres = await PGlite.create({ loadDataDir });
  const server = new PGLiteSocketServer({ db: postgres, host: "127.0.0.1", port: 0 });
  await server.start();
  return {
    connectionString: `postgres://postgres:postgres@${server.getServerConn()}/postgres`,
    close: async () => {
      await server.stop();
      await postgres.close();
    },
  };
}

let migratedDir: Promise<Blob> | undefined;

async function dumpMigrated() {
  const postgres = await PGlite.create();
  await applyHistoryMigrations(postgres);
  const dir = await postgres.dumpDataDir("none");
  await postgres.close();
  return dir;
}

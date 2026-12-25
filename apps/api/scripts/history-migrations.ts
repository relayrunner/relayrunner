import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FOLDER = fileURLToPath(new URL("../migrations-history", import.meta.url));

/** A connection to Postgres: a pg client, or PGlite in tests. */
type Connection = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };

/**
 * Applies the migrations a history database doesn't have yet, oldest first, each in a transaction,
 * and returns their names. Like Wrangler's for D1, it goes by file name. Drizzle's own migrator only
 * runs what's newer than the last one applied, so it would skip a migration from a branch that
 * merges after a later one.
 */
export async function applyHistoryMigrations(connection: Connection, folder = FOLDER) {
  await connection.query(
    "create table if not exists history_migration (name text primary key, applied_at timestamptz not null default now())",
  );
  const { rows } = await connection.query("select name from history_migration");
  const applied = new Set((rows as { name: string }[]).map((row) => row.name));
  const pending = readdirSync(folder)
    .filter((file) => file.endsWith(".sql") && !applied.has(file))
    .sort();
  for (const name of pending) {
    await connection.query("begin");
    try {
      const statements = readFileSync(join(folder, name), "utf8").split("--> statement-breakpoint");
      for (const statement of statements) await connection.query(statement);
      await connection.query("insert into history_migration (name) values ($1)", [name]);
      await connection.query("commit");
    } catch (error) {
      await connection.query("rollback");
      throw new Error(`Migration ${name} failed`, { cause: error });
    }
  }
  return pending;
}

// `pnpm --filter @relayrunner/api history:migrate [--reset]`: applies migrations-history to the
// Postgres database in HISTORY_DATABASE_URL (docs/history-database.md). The URL has to be the
// direct one, on port 5432, and not the connection pooler's.
//
//   --reset  Drops every table first. Staging only: it also needs HISTORY_ALLOW_RESET=staging.
import pg from "pg";
import { applyHistoryMigrations } from "./history-migrations.ts";

const url = process.env.HISTORY_DATABASE_URL;
if (!url) throw new Error("Set HISTORY_DATABASE_URL to the database's direct URL.");
// PlanetScale's URLs carry this. It means the system's certificates, which Node already uses, but pg
// would look for a file called "system".
const connectionString = url.replace(/([?&])sslrootcert=system(&|$)/, (_, before, after) =>
  after ? before : "",
);
const reset = process.argv.includes("--reset");
if (reset && process.env.HISTORY_ALLOW_RESET !== "staging")
  throw new Error("--reset drops every table. Set HISTORY_ALLOW_RESET=staging if you mean it.");

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
await client.connect();
try {
  if (reset) {
    const { rows } = await client.query<{ name: string }>(
      "select tablename as name from pg_tables where schemaname = 'public'",
    );
    for (const { name } of rows)
      await client.query(`drop table ${client.escapeIdentifier(name)} cascade`);
    console.log(`Dropped ${rows.length} tables from the history database.`);
  }
  const names = await applyHistoryMigrations(client);
  console.log(names.length > 0 ? `Applied ${names.join(", ")}.` : "No migrations to apply.");
} finally {
  await client.end();
}

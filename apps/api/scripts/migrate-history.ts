// `pnpm --filter @relayrunner/api history:migrate [--reset]`: applies migrations-history to the
// Postgres database in HISTORY_DATABASE_URL (docs/history-database.md). The URL has to be the
// direct one, on port 5432, and not the connection pooler's.
//
//   --reset  Drops every table first. Only on this machine, or on the PlanetScale branch whose id is
//            in HISTORY_RESET_BRANCH, so a wrong URL can't wipe another branch.
import pg from "pg";
import { applyHistoryMigrations } from "./history-migrations.ts";

// Checked first because the error for a malformed URL would print it, password included.
if (!URL.canParse(process.env.HISTORY_DATABASE_URL ?? ""))
  throw new Error("Set HISTORY_DATABASE_URL to the database's direct URL.");
const url = new URL(process.env.HISTORY_DATABASE_URL!);
// PlanetScale's URLs carry this. It means the system's certificates, which Node already uses, but pg
// would look for a file called "system".
if (url.searchParams.get("sslrootcert") === "system") url.searchParams.delete("sslrootcert");
const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 15_000 });

const reset = process.argv.includes("--reset");
// PlanetScale's usernames are `<role>.<branch id>`, and the branch id is what picks the branch, even
// through a tunnel on this machine. Read from the client, since a URL's query can override both.
const branch = client.user?.split(".")[1];
const allowed = branch
  ? branch === process.env.HISTORY_RESET_BRANCH
  : ["localhost", "127.0.0.1"].includes(client.host);
if (reset && !allowed)
  throw new Error("--reset drops every table, and this isn't the branch in HISTORY_RESET_BRANCH.");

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

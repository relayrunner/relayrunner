// `pnpm --filter @relayrunner/api history:migrate [--reset]`: applies migrations-history to the
// Postgres database in HISTORY_DATABASE_URL (docs/history-database.md). The URL has to be the
// direct one, on port 5432, and not the connection pooler's.
//
//   --reset  Drops every table first. Only on this machine, or on the PlanetScale branch whose id is
//            in HISTORY_RESET_BRANCH, so a wrong URL can't wipe another branch.
import { applyHistoryMigrations } from "./history-migrations.ts";
import { isBranch, serverClient, serverUrl } from "./postgres-server.ts";

const client = serverClient(serverUrl("HISTORY_DATABASE_URL"));

const reset = process.argv.includes("--reset");
if (reset && !isBranch(client, process.env.HISTORY_RESET_BRANCH))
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

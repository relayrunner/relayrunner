import { defineConfig } from "drizzle-kit";

// The Postgres history database (docs/history-database.md). Only generates SQL into
// ./migrations-history, and scripts/migrate-history.ts applies it. Prefixes are timestamps for the
// same reason as in drizzle.config.ts.
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/history/schema.ts", "./src/history/backfill-schema.ts"],
  out: "./migrations-history",
  migrations: { prefix: "timestamp" },
});

import { globSync, readFileSync } from "node:fs";
import { getTableName } from "drizzle-orm";
import { expect, test } from "vitest";
import * as schema from "./schema.ts";

const src = new URL("../", import.meta.url).pathname;
const tables = Object.entries(schema).map(([name, table]) => ({ name, sql: getTableName(table) }));

/** How many times a file writes to a table that's copied to the history database. */
function writesIn(code: string) {
  return tables.reduce((total, { name, sql }) => {
    // `schema.jobTiming`, `const table = schema.jobTiming`, and `{ jobTiming: t } = schema`.
    const aliases = [...code.matchAll(new RegExp(`const (\\w+) = schema\\.${name}\\b`, "g"))];
    const renamed = [...code.matchAll(/const \{([^}]*)\} = schema\b/g)].flatMap(([, names]) =>
      [...names!.matchAll(new RegExp(`\\b${name}\\b(?:: (\\w+))?`, "g"))].map((m) => m[1] ?? name),
    );
    const names = new Set([`schema\\.${name}`, ...aliases.map((m) => m[1]!), ...renamed]);
    const any = `(?:${[...names].join("|")})`;
    const writes = [
      new RegExp(`\\.(?:insert|update|delete)\\(\\s*${any}\\s*\\)`, "g"),
      new RegExp(`purgeBefore\\(\\s*\\w+,\\s*${any}\\s*,`, "g"),
      new RegExp(`(?:insert (?:or \\w+ )?into|update|delete from) \\$\\{${any}\\}`, "gi"),
      new RegExp(`(?:insert (?:or \\w+ )?into|update|delete from) ${sql}\\b`, "gi"),
    ];
    return total + writes.reduce((sum, pattern) => sum + [...code.matchAll(pattern)].length, 0);
  }, 0);
}

// A write nobody copies leaves the history database out of date without an error. If this fails,
// call copyToHistory after the new write (docs/history-database.md), then change the count here.
test("every write to a copied table is known", () => {
  const found: Record<string, number> = {};
  for (const file of globSync("**/*.ts", { cwd: src })) {
    if (/(\.test|testing[\w-]*)\.ts$/.test(file) || file.startsWith("history/")) continue;
    const writes = writesIn(readFileSync(src + file, "utf8"));
    if (writes) found[file] = writes;
  }
  expect(found).toEqual({
    "ingest/activity-log.ts": 1,
    "ingest/job-timings.ts": 6, // Two are the hourly cleanup's.
    "ingest/jobs.ts": 7,
    "ingest/run-history.ts": 2,
    "ingest/unfinished-jobs.ts": 3,
    "operator/admin-delete.ts": 3, // Copied by its users_deleted and installations_deleted messages.
    "reports/runs.ts": 2, // One is the hourly cleanup's.
    "routing/route-decisions.ts": 2,
    // Copied by its caller, once the batch it's part of is written.
    "ingest/job-cost.ts": 1,
    // The hourly cleanup, which the history database does for itself (tidyHistory).
    "ingest/archive.ts": 1,
    "ingest/retention.ts": 3,
  });
});

import { describe, expect, test } from "vitest";
import { placeHold, spendableMicros } from "../holds.ts";
import { connectAgain } from "../testing-postgres.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { createDb, schema } from "./index.ts";
import { toPostgresSql } from "./postgres.ts";

// The layer itself is tested by running the API's tests on Postgres (docs/postgres.md).
test.each([
  ["placeholders in order", "a = ? and b = ?", "a = $1 and b = $2"],
  ["numbered placeholders", "a = ?1 and b = ?12", "a = $1 and b = $12"],
  ["Drizzle's quotes", "select `id` from `user`", 'select "id" from "user"'],
  ["question marks in text and comments", "'it''s ?' || ? -- why?\n", "'it''s ?' || $1 -- why?\n"],
  [
    "an upsert's target without its table",
    'on conflict ("job"."run", "job"."id") do update set "n" = "job"."n" + ?',
    'on conflict ("run", "id") do update set "n" = "job"."n" + $1',
  ],
  [
    "ids the database picks, in every row",
    'insert into "event" ("id", "type") values (null, ?), (null, ?)',
    'insert into "event" ("id", "type") values (default, $1), (default, $2)',
  ],
  [
    "SQLite's own row ids and index hints",
    "select rowid from job indexed by job_idx where rowid > ?",
    "select ctid from job where ctid > $1",
  ],
])("translates %s", (_, sqlite, postgres) => {
  expect(toPostgresSql(sqlite)).toBe(postgres);
});

// D1 runs one query at a time. Postgres runs them side by side, one for each connection.
describe.skipIf(!onPostgres)("requests at the same time", () => {
  test("two holds never fit the same money", async () => {
    const db = createDb((await createTestEnv()).DB);
    // Several, since one race can end well by luck.
    const workspaces = ["a", "b", "c", "d", "e", "f", "g", "h"];
    await db.insert(schema.balanceCredit).values(
      workspaces.map((id) => ({
        id,
        workspaceId: id,
        githubAccountId: 77,
        amountMicros: 3_000,
        source: "stripe" as const,
        idempotencyKey: id,
        createdAt: new Date(0),
      })),
    );
    const connections = await Promise.all(Array.from({ length: 10 }, connectAgain));
    for (const workspaceId of workspaces) {
      const holds = await Promise.all(
        connections.map((connection, n) =>
          placeHold(createDb(connection), {
            holdId: `${workspaceId}-${n}`,
            requestId: null,
            workspaceId,
            provider: "mock",
            label: "label",
            amountMicros: 1_000,
            at: 0,
          }),
        ),
      );
      expect(holds.filter((hold) => hold.placed)).toHaveLength(3);
      expect(await spendableMicros(db, workspaceId)).toBe(0);
    }
  });
});

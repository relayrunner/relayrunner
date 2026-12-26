import { expect, test } from "vitest";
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

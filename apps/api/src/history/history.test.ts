import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { getTableColumns, getTableName, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { getTableConfig as getD1TableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import * as d1Schema from "../db/schema.ts";
import { applyHistoryMigrations } from "../../scripts/history-migrations.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import * as testing from "../testing.ts";
import { createTestHistory } from "../testing-history.ts";
import { checkHistoryDb, withHistoryDb } from "./index.ts";
import * as schema from "./schema.ts";

const tables = Object.values(schema).filter((value) => is(value, PgTable));
const d1Tables = new Map(
  Object.values(d1Schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => [getTableName(table), table]),
);

let history: Awaited<ReturnType<typeof createTestHistory>>;
beforeAll(async () => {
  history = await createTestHistory();
});
afterAll(() => history.close());

const NOW = new Date("2026-12-20T09:00:00.123Z");
// Past what a 32-bit integer holds, as GitHub's ids are.
const JOB_ID = 58_123_456_789;

const job = {
  id: JOB_ID,
  installationId: 1,
  repositoryId: 2,
  repositoryFullName: "acme/app",
  runId: 17_123_456_789,
  runAttempt: 1,
  workflowName: "CI",
  name: "test",
  labels: ["ubuntu-latest", "x64"],
  completedAt: NOW,
  ranSteps: true,
  steps: [["Run tests", 12]] as [string, number][],
  costMicros: 5_000_000_000,
  createdAt: NOW,
  updatedAt: NOW,
};

describe("the history schema", () => {
  // A column added to only one of the two would be lost when rows are copied.
  test.each(tables.map((table) => [getTableName(table), table] as const))(
    "%s has the same columns as in D1",
    (name, table) => {
      const shape = (columns: ReturnType<typeof getTableColumns>) =>
        Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            key,
            { name: column.name, notNull: column.notNull, type: kind(column) },
          ]),
        );
      expect(shape(getTableColumns(table))).toEqual(shape(getTableColumns(d1Tables.get(name)!)));
      // What stops a repeated write from adding a second row.
      expect(uniqueKeys(getTableConfig(table))).toEqual(
        uniqueKeys(getD1TableConfig(d1Tables.get(name)!)),
      );
    },
  );

  // D1's integers hold 64 bits and Postgres's 32, so an id or a time copied as one would overflow.
  test("only small numbers are 32-bit integers", () => {
    const small = tables.flatMap((table) =>
      getTableConfig(table)
        .columns.filter((column) => column.getSQLType() === "integer")
        .map((column) => column.name),
    );
    expect(new Set(small)).toEqual(
      new Set(["run_attempt", "pull_request_number", "usage_type", "cost_basis"]),
    );
  });

  test("its migrations make the tables it describes", async () => {
    const columns = await withHistoryDb(history, (db) =>
      db.execute<{ table: string; column: string; type: string; nullable: string }>(
        sql`select table_name as table, column_name as column, data_type as type, is_nullable as nullable
          from information_schema.columns
          where table_schema = 'public' and table_name <> 'history_migration'`,
      ),
    );
    const described = tables.flatMap((table) =>
      getTableConfig(table).columns.map((column) => ({
        table: getTableName(table),
        column: column.name,
        type: column.getSQLType(),
        nullable: column.notNull ? "NO" : "YES",
      })),
    );
    const order = (rows: { table: string; column: string }[]) =>
      rows.toSorted((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`));
    expect(order(columns.rows)).toEqual(order(described));
  });
});

test("a migration from a branch that lands late still runs, and a failed one leaves nothing", async () => {
  const postgres = await PGlite.create();
  const folder = mkdtempSync(join(tmpdir(), "history-"));
  const add = (name: string, statements: string) => writeFileSync(join(folder, name), statements);
  add("20260102_later.sql", "create table later (id int)");
  expect(await applyHistoryMigrations(postgres, folder)).toEqual(["20260102_later.sql"]);
  add("20260101_earlier.sql", "create table earlier (id int)");
  expect(await applyHistoryMigrations(postgres, folder)).toEqual(["20260101_earlier.sql"]);
  expect(await applyHistoryMigrations(postgres, folder)).toEqual([]);

  add("20260103_bad.sql", "create table half (id int);\n--> statement-breakpoint\nselect nothing");
  await expect(applyHistoryMigrations(postgres, folder)).rejects.toThrow("20260103_bad.sql");
  const { rows } = await postgres.query("select to_regclass('half') as half");
  expect(rows).toEqual([{ half: null }]);
  rmSync(folder, { recursive: true });
  await postgres.close();
});

/** What a column holds, whichever database it's in. */
function kind(column: { dataType: string }) {
  // The history schema's times are a custom type, and D1's a Date over an integer.
  return column.dataType === "custom" ? "date" : column.dataType;
}

/** The columns of a table's primary key and of each unique index, whichever database it's in. */
function uniqueKeys(config: {
  columns: { name: string; primary: boolean }[];
  primaryKeys: { columns: { name: string }[] }[];
  indexes: { config: { unique: boolean; columns: unknown[] } }[];
}) {
  const names = (columns: unknown[]) =>
    columns.map((column) => (column as { name?: string }).name ?? "expression").join();
  return [
    ...config.columns.filter((column) => column.primary).map((column) => column.name),
    ...config.primaryKeys.map((key) => names(key.columns)),
    ...config.indexes.filter((index) => index.config.unique).map((i) => names(i.config.columns)),
  ].toSorted();
}

describe("withHistoryDb", () => {
  test("gives back what was written, and a repeated write changes nothing", async () => {
    const write = () =>
      withHistoryDb(history, (db) =>
        db.insert(schema.jobTiming).values(job).onConflictDoNothing().returning(),
      );
    expect(await write()).toEqual([expect.objectContaining(job)]);
    expect(await write()).toEqual([]);
  });

  test("gives raw SQL its bigints as numbers, as D1 does", async () => {
    const { rows } = await withHistoryDb(history, (db) =>
      db.execute(sql`select ${JOB_ID}::bigint as id, null::bigint as none`),
    );
    expect(rows).toEqual([{ id: JOB_ID, none: null }]);
  });

  test("closes the connection when the work fails", async () => {
    await expect(
      withHistoryDb(history, () => Promise.reject(new Error("no luck"))),
    ).rejects.toThrow("no luck");
    // The test database takes one connection at a time, so this one needs the last to be gone.
    await expect(checkHistoryDb(history)).resolves.toBeUndefined();
  });
});

describe("checkHistoryDb", () => {
  // The 15-minute cron, as Cloudflare calls it. Its other tasks reach for GitHub and may fail here.
  const runCron = async (testEnv: Env, HISTORY?: { connectionString: string }) => {
    const env = { ...testEnv, HISTORY: HISTORY as Hyperdrive | undefined };
    const controller = { cron: "*/15 * * * *", scheduledTime: NOW.getTime(), noRetry() {} };
    await Promise.resolve(worker.scheduled(controller as ScheduledController, env)).catch(() => {});
    const issues = await createDb(env.DB).select().from(d1Schema.healthIssue);
    return issues.map((issue) => issue.key);
  };

  test("runs in the cron only where there's a history database, and reports one that's down", async () => {
    const env = await testing.createTestEnv();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const checked = () =>
      info.mock.calls.filter((line) => JSON.stringify(line).includes("history.checked")).length;
    expect(await runCron(env)).not.toContain("cron:checkHistoryDb");
    expect(checked()).toBe(0);
    expect(await runCron(env, history)).not.toContain("cron:checkHistoryDb");
    expect(checked()).toBe(1);
    const gone = { connectionString: "postgres://postgres@127.0.0.1:1/postgres" };
    expect(await runCron(env, gone)).toContain("cron:checkHistoryDb");
    info.mockRestore();
  });

  test("fails when the migrations haven't run", async () => {
    const empty = await createTestHistory({ migrated: false });
    await expect(checkHistoryDb(empty)).rejects.toThrow();
    await empty.close();
  });
});

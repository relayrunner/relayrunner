import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import type { Env } from "./env.ts";
import { createTestHistory } from "./testing-history.ts";
import { postgresSchema } from "../scripts/postgres-schema.ts";
import { createTestEnv } from "./testing.ts";
import { finishCopy } from "./postgres-copy/finish.ts";
import { copyAppDatabase } from "./postgres-copy/index.ts";
import { TABLES } from "./postgres-copy/tables.ts";

export const NOW = 1_790_000_000_000;
export const FAST = { runMs: 20_000, restFactor: 0, idleMs: 60_000 };

let postgres: Awaited<ReturnType<typeof createTestHistory>>;
export let env: Env;

/** Queries the copy. It takes one connection at a time, so each opens its own. */
export async function query(sql: string, params: unknown[] = []) {
  const client = new Client({ connectionString: postgres.connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

export const d1 = (sql: string, ...params: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...params)
    .run();
export const copy = (pace = {}) => copyAppDatabase(env, { ...FAST, ...pace });

export const addInstallation = (id: number) =>
  d1(
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (?, ?, ?, 'Organization', ?, ?)",
    id,
    id,
    `org-${id}`,
    NOW,
    NOW,
  );
export const addRepository = (id: number, name = `org/repo-${id}`) =>
  d1(
    "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (?, 1, ?, 1, ?, ?, ?)",
    id,
    name,
    NOW,
    NOW,
    NOW,
  );
// A big table with a unique index besides its key, and a real number.
export const addUsage = (id: number, sku: string, quantity = 0.1) =>
  d1(
    "insert into actions_usage (id, installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (?, 1, ?, 'repo', ?, 'minutes', ?, 0, 0, ?, ?)",
    id,
    NOW,
    sku,
    quantity,
    NOW,
    NOW,
  );
export const usage = () => query("select id, sku, quantity from actions_usage order by id");
export const names = () => query("select id, full_name from github_repository order by id");

/** Statistics that say every table is small, as production's do. */
export async function oldStatistics() {
  await d1("analyze");
  await d1("delete from sqlite_stat1");
  for (const { name } of TABLES) {
    const { results } = await env.DB.prepare(`pragma index_list("${name}")`).all<{
      name: string;
    }>();
    for (const index of [null, ...results.map((each) => each.name)])
      await d1("insert into sqlite_stat1 (tbl, idx, stat) values (?, ?, ?)", name, index, "836");
  }
  await d1("analyze sqlite_schema");
}

/** Deleting a row also looks for rows that point at it, which is the schema's business. */
export async function expectNoScans(DB: D1Database, queries: string[]) {
  for (const sql of queries) {
    const { results } = await DB.prepare(`explain query plan ${sql}`)
      .bind(...(sql.match(/\?/g) ?? []).map(() => "[1]"))
      .all<{ detail: string }>();
    const plan = results.map(({ detail }) => detail).join("; ");
    const name = /(?:from|join) "(\w+)"/.exec(sql)![1];
    expect(plan, sql).toMatch(new RegExp(`SEARCH (${name}|t)\\b`));
    expect(plan, sql).not.toMatch(new RegExp(`SCAN (${name}|t)\\b|TEMP B-TREE`));
  }
}

export const back = (pace = {}) =>
  copyAppDatabase({ ...env, APP_DATABASE: "postgres" }, { ...FAST, ...pace });
export const again = () => query("update d1_copy.progress set done_at = null");
export const inD1 = async (table = "actions_usage", columns = "id, sku, quantity") =>
  (await env.DB.prepare(`select ${columns} from ${table} order by 1`).all()).results;
export const finish = () => finishCopy(env);
export const listForeignKeys = async () => {
  await query("create schema app_migrations; create table app_migrations.foreign_key (sql text)");
  await query("insert into app_migrations.foreign_key select unnest($1::text[])", [
    postgresSchema().foreignKeys.map((sql) => `${sql} not valid`),
  ]);
};
/** Copies everything, up to the deploy that switches. */
export const close = async () => {
  await copy();
  env.APP_DATABASE_COPY = "closing";
  await copy();
  await listForeignKeys();
};
export const dropForeignKeys = async () => {
  await query(
    (
      await query(
        "select format('alter table %s drop constraint %I', conrelid::regclass, conname) as sql from pg_constraint where contype = 'f'",
      )
    )
      .map(({ sql }) => sql)
      .join(";"),
  );
};
/** Workers from before the switch have stopped. */
export const oldWorkersStop = () => query("update d1_copy.state set paused_until = 0");
export const switchOver = async () => {
  await close();
  expect(await finish()).toBe(true);
  await oldWorkersStop();
  expect(await back()).toMatchObject({ tablesLeft: [], leftovers: [], saved: 0, deleted: 0 });
};

/** Each suite owns one Postgres server and starts each test with two empty databases. */
export function setupCopy() {
  beforeAll(async () => {
    postgres = await createTestHistory({ migrated: false });
  });
  afterAll(() => postgres.close());

  beforeEach(async () => {
    const { functions, tables, indexes } = postgresSchema();
    await query(
      "drop schema if exists d1_copy cascade; drop schema if exists app_migrations cascade; drop schema public cascade",
    );
    await query(["create schema public", ...functions, ...tables, ...indexes].join(";\n"));
    env = await createTestEnv({
      env: {
        APP_DB: { connectionString: postgres.connectionString } as Hyperdrive,
        APP_DATABASE_COPY: "on",
      },
    });
    await addInstallation(1);
  });
}

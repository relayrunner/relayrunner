import { readFileSync } from "node:fs";
import { parseJsonc } from "../../scripts/container-images.ts";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { overloadedD1, recordPrimaryQueries } from "../testing-d1.ts";
import { createTestHistory } from "../testing-history.ts";
import { postgresSchema } from "../../scripts/postgres-schema.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { withAppDatabase } from "../db/connect.ts";
import { finishCopy } from "./finish.ts";
import { finishCopyBack } from "./finish-back.ts";
import { copyAppDatabase } from "./index.ts";
import {
  CHANGES,
  deletesUnder,
  STOP_POSTGRES,
  stopD1,
  TABLES,
  TRACKED,
  triggersOf,
} from "./tables.ts";

const NOW = 1_790_000_000_000;
const FAST = { runMs: 20_000, restFactor: 0, idleMs: 60_000 };

let postgres: Awaited<ReturnType<typeof createTestHistory>>;
let env: Env;

/** Queries the copy. It takes one connection at a time, so each opens its own. */
async function query(sql: string, params: unknown[] = []) {
  const client = new Client({ connectionString: postgres.connectionString });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

const d1 = (sql: string, ...params: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...params)
    .run();
const copy = (pace = {}) => copyAppDatabase(env, { ...FAST, ...pace });

const addInstallation = (id: number) =>
  d1(
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (?, ?, ?, 'Organization', ?, ?)",
    id,
    id,
    `org-${id}`,
    NOW,
    NOW,
  );
const addRepository = (id: number, name = `org/repo-${id}`) =>
  d1(
    "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (?, 1, ?, 1, ?, ?, ?)",
    id,
    name,
    NOW,
    NOW,
    NOW,
  );
// A big table with a unique index besides its key, and a real number.
const addUsage = (id: number, sku: string, quantity = 0.1) =>
  d1(
    "insert into actions_usage (id, installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (?, 1, ?, 'repo', ?, 'minutes', ?, 0, 0, ?, ?)",
    id,
    NOW,
    sku,
    quantity,
    NOW,
    NOW,
  );
const usage = () => query("select id, sku, quantity from actions_usage order by id");
const names = () => query("select id, full_name from github_repository order by id");

/** Statistics that say every table is small, as production's do. */
async function oldStatistics() {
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
async function expectNoScans(DB: D1Database, queries: string[]) {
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

test("every table has a key, and only big tables have triggers", () => {
  for (const { name, key, columns } of TABLES) {
    expect(key.length, name).toBeGreaterThan(0);
    expect(columns, name).toEqual(expect.arrayContaining(key));
  }
  expect(TABLES.filter(({ tracked }) => tracked)).toHaveLength(TRACKED.size);
});

test.skipIf(onPostgres)("knows which tables other tables point at", async () => {
  const { DB } = await createTestEnv();
  const { results } = await DB.prepare(
    `select distinct f."table" as name from sqlite_master as m, pragma_foreign_key_list(m.name) as f where m.type = 'table'`,
  ).all<{ name: string }>();
  const parents = TABLES.filter(({ parent }) => parent).map(({ name }) => name);
  expect(parents.sort()).toEqual(results.map(({ name }) => name).sort());
});

test("staging runs production's crons", () => {
  const config = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
  const { triggers, env: environments } = parseJsonc(config) as {
    triggers: { crons: string[] };
    env: { staging: { triggers: { crons: string[] } } };
  };
  expect(environments.staging.triggers.crons).toEqual(triggers.crons);
});

describe.skipIf(onPostgres)("copying D1 to Postgres", () => {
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

  test("copies every table, a page at a time", async () => {
    await addRepository(7, "org/ünï (a) '\"\\\n");
    for (let id = 1; id <= 95; id += 1) await addUsage(id, `sku ${id}`, id / 3);
    expect(await copy()).toMatchObject({ tablesLeft: [], leftovers: [], missed: [] });
    expect(await query("select id, full_name, private from github_repository")).toEqual([
      { id: 7, full_name: "org/ünï (a) '\"\\\n", private: true },
    ]);
    const copied = await usage();
    expect(copied).toHaveLength(95);
    expect(copied[9]).toEqual({ id: 10, sku: "sku 10", quantity: 10 / 3 });
  });

  test("copies what changed in a big table after its first pass", async () => {
    await addUsage(1, "a");
    await addUsage(2, "b");
    await addUsage(3, "c");
    await copy();
    await d1("update actions_usage set quantity = 5 where id = 1");
    await d1("update actions_usage set id = 20 where id = 2");
    await d1("delete from actions_usage where id = 3");
    await addUsage(4, "d");
    expect(await copy()).toMatchObject({ changes: 5, saved: 3 });
    expect(await usage()).toEqual([
      { id: 1, sku: "a", quantity: 5 },
      { id: 4, sku: "d", quantity: 0.1 },
      { id: 20, sku: "b", quantity: 0.1 },
    ]);
    const listed = await env.DB.prepare(`select count(*) as n from ${CHANGES}`).first("n");
    expect(listed).toBe(0);
  });

  test("copies the rows a deleted parent takes with it", async () => {
    await addUsage(1, "a");
    await copy();
    await d1("delete from github_installation where id = 1");
    await copy({ rereadMs: 0, runMs: 1_500 });
    expect(await usage()).toEqual([]);
    expect(await query("select id from github_installation")).toEqual([]);
  });

  test("reads small tables again, and writes only the rows that differ", async () => {
    await addRepository(1);
    await addRepository(2);
    await addRepository(3);
    await copy();
    const versions = () => query("select id, xmin::text from github_repository order by id");
    const before = await versions();
    await d1("update github_repository set full_name = 'org/new' where id = 2");
    await d1("delete from github_repository where id = 3");
    await copy({ rereadMs: 0, runMs: 1_500 });
    expect(await names()).toEqual([
      { id: 1, full_name: "org/repo-1" },
      { id: 2, full_name: "org/new" },
    ]);
    const after = await versions();
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).not.toEqual(before[1]);
  });

  test("a unique value can move between rows", async () => {
    await addUsage(1, "a");
    await addUsage(2, "b");
    await copy();
    await d1("update actions_usage set sku = 'c' where id = 1");
    await d1("update actions_usage set sku = 'a' where id = 2");
    await d1("update actions_usage set sku = 'b' where id = 1");
    await copy();
    expect(await usage()).toMatchObject([{ sku: "b" }, { sku: "a" }]);
  });

  test("a row waits for the row that still holds its unique value in Postgres", async () => {
    await addUsage(1, "a");
    await copy();
    // Copied by hand, as if row 1's own change came on a later page.
    await query("update actions_usage set id = 50");
    await addUsage(2, "z");
    await d1("update actions_usage set id = 3 where id = 1");
    expect(await copy()).toMatchObject({ leftovers: [{ table_name: "actions_usage", rows: 1 }] });
    await query("delete from actions_usage where id = 50");
    expect(await copy()).toMatchObject({ leftovers: [] });
    expect(await usage()).toMatchObject([{ id: 2 }, { id: 3, sku: "a" }]);
  });

  test("leaves over only the row Postgres can't hold", async () => {
    for (let id = 1; id <= 9; id += 1) await addUsage(id, id === 5 ? "bad\0" : `sku ${id}`);
    const status = await copy();
    expect(status).toMatchObject({ tablesLeft: [], leftovers: [{ table_name: "actions_usage" }] });
    expect((await usage()).map(({ id }) => id)).toEqual([1, 2, 3, 4, 6, 7, 8, 9]);
    await d1("update actions_usage set sku = 'good' where id = 5");
    expect(await copy()).toMatchObject({ leftovers: [] });
    expect(await usage()).toHaveLength(9);
  });

  test("leaves over a row whose key Postgres can't hold, wherever it is on the page", async () => {
    const addDay = (day: string) =>
      d1(
        "insert into actions_usage_day (installation_id, day, used_minutes) values (1, ?, 1)",
        day,
      );
    for (let n = 10; n < 65; n += 1) await addDay(n % 5 === 4 ? `${n}\0` : `${n}`);
    const status = await copy();
    expect(status).toMatchObject({
      tablesLeft: [],
      leftovers: [{ table_name: "actions_usage_day", rows: 11 }],
    });
    expect(await query("select day from actions_usage_day")).toHaveLength(44);
  });

  test("leaves over a row with a fraction in a whole number of its key", async () => {
    for (const day of [1, 2, 2.5, 3])
      await d1(
        "insert into runner_wait_day (day, provider, platform, vcpus, installation_id) values (?, 'a', 'linux', 0.5, 1)",
        day,
      );
    const leftovers = [{ table_name: "runner_wait_day", rows: 1 }];
    expect(await copy()).toMatchObject({ tablesLeft: [], leftovers });
    // Also when its change is on the list.
    await d1("update runner_wait_day set jobs = 2");
    expect(await copy()).toMatchObject({ leftovers });
    expect(await query("select day, vcpus, jobs from runner_wait_day order by day")).toEqual(
      [1, 2, 3].map((day) => ({ day, vcpus: 0.5, jobs: 2 })),
    );
  });

  test("many rows waiting for a unique value don't stop the copy", async () => {
    await copy();
    await query(
      `insert into d1_copy.leftover select 'actions_usage', '[' || n || ']', $1, 0 from generate_series(1, 1200) n`,
      ["another row has one of its unique values"],
    );
    expect(await copy()).toMatchObject({ leftovers: [{ rows: 700 }] });
    await query("update d1_copy.leftover set error = 'bad'");
    await query(
      "insert into d1_copy.leftover select 'actions_usage', '[' || n || ']', 'bad', 1 from generate_series(5000, 6000) n",
    );
    await expect(copy()).rejects.toThrow("refused 1201 rows, such as: bad");
  });

  test("a long list of changes is read in pages", async () => {
    await copy();
    for (let id = 1; id <= 130; id += 1) await addUsage(id, `sku ${id}`);
    await copy();
    expect(await usage()).toHaveLength(130);
  });

  test("a pass over a big table finds and mends a change its list missed", async () => {
    await addUsage(1, "a");
    await copy();
    await query("update actions_usage set quantity = 9");
    await query(
      "insert into actions_usage select 8, installation_id, cycle_start, 'x', sku, unit_type, 1, 0, 0, 0, 0 from actions_usage",
    );
    await query("update d1_copy.progress set done_at = null");
    expect(await copy()).toMatchObject({ missed: ["actions_usage"] });
    expect(await usage()).toEqual([{ id: 1, sku: "a", quantity: 0.1 }]);
    await query("update d1_copy.progress set done_at = null");
    expect(await copy()).toMatchObject({ missed: [] });
  });

  test("a change still on the list doesn't count as missed", async () => {
    await addUsage(1, "a");
    await copy();
    await query("update d1_copy.progress set done_at = null");
    // Changed after the list was read, before the page is.
    const { DB } = env;
    let changed = false;
    env.DB = {
      ...DB,
      prepare: (sql: string) => {
        const statement = DB.prepare(sql);
        if (changed || !/^select[^]*from "actions_usage" not indexed\s+order by/.test(sql))
          return statement;
        changed = true;
        const bind = statement.bind.bind(statement);
        statement.bind = (...values) => {
          void DB.prepare("update actions_usage set quantity = 7").run();
          return bind(...values);
        };
        return statement;
      },
    } as D1Database;
    expect(await copy()).toMatchObject({ missed: [] });
    expect(changed).toBe(true);
    expect(await usage()).toMatchObject([{ quantity: 7 }]);
  });

  test("copies a big table again when a migration dropped its triggers", async () => {
    await addUsage(1, "a");
    await copy();
    const table = TABLES.find(({ name }) => name === "actions_usage")!;
    for (const name of triggersOf(table).keys()) await d1(`drop trigger ${name}`);
    await d1("update actions_usage set quantity = 5");
    await copy();
    expect(await usage()).toMatchObject([{ quantity: 5 }]);
    await d1("update actions_usage set quantity = 6");
    await copy();
    expect(await usage()).toMatchObject([{ quantity: 6 }]);
  });

  test("drops the triggers of a table that's no longer tracked", async () => {
    const triggers = () =>
      env.DB.prepare("select count(*) as n from sqlite_master where type = 'trigger'").first("n");
    await copy();
    const before = await triggers();
    await d1(
      "create trigger postgres_copy_github_repository_insert after insert on github_repository begin select 1; end",
    );
    await copy();
    expect(await triggers()).toBe(before);
  });

  test("a page's size carries over to the next run", async () => {
    for (let id = 1; id <= 95; id += 1) await addUsage(id, `sku ${id}`);
    await copy();
    const size = () =>
      query("select page_size from d1_copy.progress where table_name = 'actions_usage'");
    const [before] = await size();
    expect(before.page_size).toBeGreaterThan(20);
    await query("update d1_copy.progress set done_at = null");
    await copy();
    expect((await size())[0].page_size).toBeGreaterThanOrEqual(before.page_size);
  });

  test("starts over when either database was made again", async () => {
    await addUsage(1, "a");
    await copy();
    await query("drop schema d1_copy cascade");
    await query("truncate actions_usage");
    await d1("update actions_usage set quantity = 5");
    await copy();
    expect(await usage()).toMatchObject([{ quantity: 5 }]);
    env.DB = (await createTestEnv()).DB;
    await addInstallation(1);
    await addUsage(2, "b");
    await copy();
    await d1("update actions_usage set quantity = 3");
    await copy();
    expect(await usage()).toEqual([{ id: 2, sku: "b", quantity: 3 }]);
  });

  test("stops and waits while D1 is overloaded or slow", async () => {
    const { DB } = env;
    env.DB = overloadedD1(DB, () => Infinity);
    expect(await copy({ pauseMs: 400 })).toBeNull();
    env.DB = DB;
    expect(await copy()).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 450));
    let answers = 0;
    // Every query is slow, or only the first.
    const slowD1 = (slow: number) =>
      new Proxy(DB, {
        get(target, name) {
          const value = Reflect.get(target, name);
          if (name !== "prepare") return typeof value === "function" ? value.bind(target) : value;
          return (sql: string) => {
            answers += 1;
            const until = Date.now() + (answers <= slow ? 25 : 0);
            while (Date.now() < until);
            return target.prepare(sql);
          };
        },
      });
    env.DB = slowD1(1);
    expect(await copy({ slowMs: 20 })).toMatchObject({ tablesLeft: [] });
    answers = 0;
    env.DB = slowD1(Infinity);
    expect(await copy({ slowMs: 20, rereadMs: 0 })).toBeNull();
    const [state] = await query("select paused_until, holder from d1_copy.state");
    expect(state.paused_until).toBeGreaterThan(Date.now() + 60_000);
    expect(state.holder).toBeNull();
  });

  test("copies everything again when D1 went back in time", async () => {
    await addUsage(1, "a");
    await copy();
    await addUsage(2, "b");
    await copy();
    await d1("delete from actions_usage where id = 2");
    await d1(`delete from ${CHANGES}`);
    // A restore puts the list's own counter back too.
    await d1(`update sqlite_sequence set seq = 0 where name = '${CHANGES}'`);
    await copy();
    expect(await usage()).toMatchObject([{ id: 1 }]);
  });

  test("only one run copies at a time", async () => {
    await copy();
    await query("update d1_copy.state set holder = 'other', held_until = $1", [Date.now() + 9_000]);
    expect(await copy()).toBeNull();
    expect(await query("select holder from d1_copy.state")).toEqual([{ holder: "other" }]);
  });

  test("ids carry on from D1's once everything is copied", async () => {
    await addUsage(40, "a");
    await addUsage(41, "b");
    await d1("delete from actions_usage where id = 41");
    await copy();
    const [row] = await query(
      "insert into actions_usage (installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (1, 1, 'r', 's', 'u', 0, 0, 0, 0, 0) returning id",
    );
    expect(row.id).toBe(42);
  });

  test("refuses a database with foreign keys", async () => {
    await query(
      "alter table actions_usage add foreign key (installation_id) references github_installation (id)",
    );
    await expect(copy()).rejects.toThrow("foreign keys");
  });

  test("D1 finds pages and changed rows by key, with statistics as old as production's", async () => {
    await copy();
    const { DB } = env;
    await oldStatistics();
    for (const table of TABLES) {
      const key = JSON.stringify(table.key.map(() => 1));
      await query("insert into d1_copy.leftover values ($1, $2, '', 0)", [table.name, key]);
      await query("update d1_copy.progress set position = $2 where table_name = $1", [
        table.name,
        key,
      ]);
    }
    const { d1: recorded, queries } = recordPrimaryQueries(DB);
    env.DB = recorded;
    await copy();
    const lookups = queries.filter((sql) => sql.includes("json_each("));
    const pages = queries.filter((sql) => /where \(.*\) > /.test(sql));
    expect(lookups).toHaveLength(TABLES.length);
    expect(pages).toHaveLength(TABLES.length);
    await expectNoScans(DB, [...lookups, ...pages]);

    // With no statistics on the key, and another index saying 18 rows, D1 read and sorted whole tables.
    await d1("delete from sqlite_stat1");
    await d1(
      `insert into sqlite_stat1 select tbl_name, name, '18 1 1 1' from sqlite_master
        where type = 'index' and name not like 'sqlite_%'`,
    );
    await d1("analyze sqlite_schema");
    await expectNoScans(DB, pages);
  });

  test("copies a table again when a migration gave it a column", async () => {
    await addUsage(1, "a");
    await copy();
    const table = TABLES.find(({ name }) => name === "actions_usage")!;
    const { columns } = table;
    table.columns = columns.filter((column) => column !== "quantity");
    try {
      await copy();
      // The migration fills it, and the Worker from before the deploy copies the rows without it.
      await d1("update actions_usage set quantity = 5");
      expect(await copy()).toMatchObject({ changes: 1, saved: 0 });
    } finally {
      table.columns = columns;
    }
    expect(await copy()).toMatchObject({ tablesLeft: [], saved: 1, missed: [] });
    expect(await usage()).toMatchObject([{ quantity: 5 }]);
  });

  test("compares every table again once it's closing", async () => {
    await addUsage(1, "a");
    await copy();
    await query("update actions_usage set quantity = 9");
    expect(await copy()).toMatchObject({ saved: 0, missed: [] });
    env.APP_DATABASE_COPY = "closing";
    expect(await copy({ runMs: 0 })).toMatchObject({ tablesLeft: { length: TABLES.length } });
    expect(await copy()).toMatchObject({ tablesLeft: [], saved: 1, missed: ["actions_usage"] });
    expect(await copy()).toMatchObject({ pages: 0 });
  });

  describe("copying back to D1", () => {
    const back = (pace = {}) =>
      copyAppDatabase({ ...env, APP_DATABASE: "postgres" }, { ...FAST, ...pace });
    const again = () => query("update d1_copy.progress set done_at = null");
    const inD1 = async (table = "actions_usage", columns = "id, sku, quantity") =>
      (await env.DB.prepare(`select ${columns} from ${table} order by 1`).all()).results;
    const finish = () => finishCopy(env);
    const listForeignKeys = async () => {
      await query(
        "create schema app_migrations; create table app_migrations.foreign_key (sql text)",
      );
      await query("insert into app_migrations.foreign_key select unnest($1::text[])", [
        postgresSchema().foreignKeys.map((sql) => `${sql} not valid`),
      ]);
    };
    /** Copies everything, up to the deploy that switches. */
    const close = async () => {
      await copy();
      env.APP_DATABASE_COPY = "closing";
      await copy();
      await listForeignKeys();
    };
    const dropForeignKeys = async () => {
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
    const oldWorkersStop = () => query("update d1_copy.state set paused_until = 0");
    const switchOver = async () => {
      await close();
      expect(await finish()).toBe(true);
      await oldWorkersStop();
      expect(await back()).toMatchObject({ tablesLeft: [], leftovers: [], saved: 0, deleted: 0 });
    };

    test("copies what changed in Postgres, and compares every table", async () => {
      await addRepository(1);
      await addUsage(1, "a");
      await addUsage(2, "b", 1 / 3);
      await addUsage(3, "c");
      await switchOver();
      await query(
        "update actions_usage set quantity = 0.30000000000000004, sku = 'ünï \"\\\n' where id = 1",
      );
      await query("update actions_usage set id = 20 where id = 2");
      await query("delete from actions_usage where id = 3");
      await query("update github_repository set private = false, installation_id = 1 where id = 1");
      expect(await back()).toMatchObject({ changes: 5, saved: 3, deleted: 2, missed: [] });
      expect(await inD1()).toEqual([
        { id: 1, sku: 'ünï "\\\n', quantity: 0.1 + 0.2 },
        { id: 20, sku: "b", quantity: 1 / 3 },
      ]);
      expect(await inD1("github_repository", "id, private")).toEqual([{ id: 1, private: 0 }]);
      expect(await query("select * from d1_changes.list")).toEqual([]);
      await again();
      expect(await back()).toMatchObject({ saved: 0, deleted: 0, missed: [] });
    });

    test("finds and mends what the list missed", async () => {
      for (let id = 1; id <= 60; id += 1) await addUsage(id, `sku ${id}`);
      await switchOver();
      await d1("update actions_usage set quantity = 9 where id = 30");
      await d1("delete from actions_usage where id = 40");
      await d1("update actions_usage set id = 100 where id = 50");
      await again();
      expect(await back()).toMatchObject({ saved: 3, deleted: 1, missed: ["actions_usage"] });
      expect(await inD1()).toEqual(await usage());
    });

    test("copies a deleted parent and its rows, and new ones in any order", async () => {
      await addUsage(1, "a");
      await switchOver();
      await query("delete from github_installation where id = 1");
      await back();
      expect(await inD1()).toEqual([]);
      expect(await inD1("github_installation", "id")).toEqual([]);
      await query(
        "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 7, 'org', 'Organization', 0, 0)",
      );
      await query(
        "insert into actions_usage (installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (7, 1, 'r', 's', 'u', 0, 0, 0, 0, 0)",
      );
      // As if the row's own change had been listed first.
      await query(
        "with old as (delete from d1_changes.list returning *) insert into d1_changes.list overriding system value select -id, table_name, row_key from old",
      );
      expect(await back()).toMatchObject({ leftovers: [] });
      expect(await inD1()).toEqual(await usage());
    });

    test("deletes the rows of a deleted parent in pages, and goes on where a run stopped", async () => {
      const count = async () => (await inD1("actions_usage", "count(*) as n"))[0]!.n;
      await d1(
        `with recursive n (id) as (select 1 union all select id + 1 from n where id < 1200)
          insert into actions_usage (id, installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at)
          select id, 1, ${NOW}, 'repo', 'sku ' || id, 'minutes', 1, 0, 0, 0, 0 from n`,
      );
      await switchOver();
      await query("delete from github_installation where id = 1");
      const { DB } = env;
      const left: unknown[] = [];
      let most = Infinity;
      env.DB = new Proxy(DB, {
        get(target, name) {
          if (name !== "batch") return Reflect.get(target, name).bind(target);
          return async (statements: D1PreparedStatement[]) => {
            if (left.length >= most) throw new Error("D1_ERROR: D1 DB is overloaded.");
            const results = await target.batch(statements);
            const n = await count();
            if (n !== left.at(-1)) left.push(n);
            return results;
          };
        },
      });
      // All 1,200 rows, and then 500 fewer.
      most = 2;
      expect(await back({ pauseMs: 0, pageMs: 0 })).toBeNull();
      expect(left).toEqual([1200, 700]);
      expect(await inD1("github_installation", "id")).toEqual([{ id: 1 }]);
      most = Infinity;
      expect(await back({ pageMs: 0 })).toMatchObject({ leftovers: [], missed: [] });
      expect(left).toEqual([1200, 700, 200, 0]);
      expect(await inD1("github_installation", "id")).toEqual([]);
    });

    test("empties a workspace before deleting it with its installation", async () => {
      await d1(
        "insert into workspace (id, installation_id, name, slug, created_at) values ('ws', 1, 'org', 'org', 0)",
      );
      await d1(
        `with recursive n (id) as (select 1 union all select id + 1 from n where id < 1200)
          insert into activity_event (id, workspace_id, type, data, occurred_at) select id, 'ws', 'test', '{}', 0 from n`,
      );
      await switchOver();
      await query("delete from github_installation where id = 1");
      const { DB } = env;
      const seen: unknown[] = [];
      env.DB = new Proxy(DB, {
        get(target, name) {
          if (name !== "batch") return Reflect.get(target, name).bind(target);
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            const row = await target
              .prepare(
                "select (select count(*) from workspace) as workspaces, (select count(*) from activity_event) as events",
              )
              .first();
            if (JSON.stringify(row) !== JSON.stringify(seen.at(-1))) seen.push(row);
            return results;
          };
        },
      });
      expect(await back({ pageMs: 0 })).toMatchObject({ leftovers: [], missed: [] });
      expect(seen).toEqual([
        { workspaces: 1, events: 1200 },
        { workspaces: 1, events: 700 },
        { workspaces: 1, events: 200 },
        { workspaces: 1, events: 0 },
        { workspaces: 0, events: 0 },
      ]);
    });

    test("finds a deleted installation's rows by index in big tables", async () => {
      await oldStatistics();
      const deletes = deletesUnder(TABLES.find(({ name }) => name === "github_installation")!);
      for (const name of ["job_timing", "workflow_run", "workflow_job", "route_decision"]) {
        const sql = deletes.find((each) => each.startsWith(`delete from "${name}"`))!;
        const { results } = await env.DB.prepare(`explain query plan ${sql}`)
          .bind("[[1]]", 500)
          .all<{ detail: string }>();
        const plan = results.map(({ detail }) => detail).join("; ");
        expect(plan, name).not.toMatch(/SCAN (?!json_each)/);
      }
    });

    test("says so when it keeps pausing without copying anything", async () => {
      await switchOver();
      const { DB } = env;
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const stuck = () =>
        errors.mock.calls.filter(([line]) => JSON.stringify(line).includes("postgres_copy.stuck"));
      try {
        env.DB = overloadedD1(DB, () => Infinity);
        for (let run = 0; run < 5; run += 1) await back({ pauseMs: 0 });
        expect(stuck()).toHaveLength(0);
        await back({ pauseMs: 0 });
        expect(stuck()).toHaveLength(1);
        env.DB = DB;
        await back();
        expect(await query("select * from d1_copy.pause")).toEqual([]);
      } finally {
        errors.mockRestore();
      }
    });

    test("rows can swap a unique value", async () => {
      await addUsage(1, "a");
      await addUsage(2, "b");
      await switchOver();
      for (const [sku, id] of [
        ["c", 1],
        ["a", 2],
        ["b", 1],
      ])
        await query("update actions_usage set sku = $1 where id = $2", [sku, id]);
      expect(await back()).toMatchObject({ leftovers: [] });
      expect(await inD1()).toMatchObject([{ sku: "b" }, { sku: "a" }]);
    });

    test("leaves over only the row D1 refuses, and tries it again", async () => {
      await switchOver();
      await query("alter table actions_usage drop constraint actions_usage_installation_id_fkey");
      const add = (id: number, installation: number) =>
        query(
          "insert into actions_usage values ($1::int, $2, 1, 'r', $1::int::text, 'u', 0, 0, 0, 0, 0)",
          [id, installation],
        );
      for (let id = 1; id <= 9; id += 1) await add(id, id === 5 ? 55 : 1);
      expect(await back()).toMatchObject({
        leftovers: [{ table_name: "actions_usage", rows: 1 }],
      });
      expect(await inD1()).toHaveLength(8);
      await query("update actions_usage set installation_id = 1 where id = 5");
      expect(await back()).toMatchObject({ leftovers: [] });
      expect(await inD1()).toHaveLength(9);
    });

    test("ids in D1 carry on from Postgres's", async () => {
      await addUsage(1, "a");
      await switchOver();
      await query("insert into actions_usage select 50, 1, 1, 'r', 's', 'u', 0, 0, 0, 0, 0");
      await query("select setval('actions_usage_id_seq', 50)");
      await query("delete from actions_usage where id = 50");
      await back();
      const { meta } = await d1(
        "insert into actions_usage (installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (1, 1, 'r', 's', 'u', 0, 0, 0, 0, 0)",
      );
      expect(meta.last_row_id).toBe(51);
    });

    test("the switch copies the last changes, and lists the app's first write", async () => {
      await addUsage(1, "a");
      await close();
      await addUsage(2, "b");
      await d1("update actions_usage set quantity = 5 where id = 1");
      const hold = (holder: string, ms: number) =>
        query("update d1_copy.state set holder = $1, held_until = $2", [holder, Date.now() + ms]);
      // Another request is finishing the copy, but stops halfway.
      await hold("finish other", 1_000);
      const started = Date.now();
      expect(await finish()).toBe(true);
      expect(Date.now() - started).toBeGreaterThan(900);
      expect(await usage()).toMatchObject([
        { id: 1, quantity: 5 },
        { id: 2, sku: "b" },
      ]);
      const [{ keys }] = await query(
        "select count(*)::int as keys from pg_constraint where contype = 'f'",
      );
      expect(keys).toBe(postgresSchema().foreignKeys.length);
      await query("update actions_usage set quantity = 6 where id = 2");
      expect(await query("select row_key from d1_changes.list")).toEqual([{ row_key: "[2]" }]);
      // Old Workers can't write to D1 anymore, and their copier changes nothing.
      for (const sql of [
        "update actions_usage set quantity = 7",
        "insert or replace into actions_usage select * from actions_usage where id = 1",
        "delete from github_installation",
      ])
        await expect(d1(sql), sql).rejects.toThrow("transient issue");
      await expect(
        d1(
          "insert or ignore into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (9, 9, 'o', 'Organization', 0, 0)",
        ),
      ).rejects.toThrow("transient issue");
      expect(await inD1()).toHaveLength(2);
      expect(await copy()).toBeNull();
      expect(await back()).toBeNull();
      await oldWorkersStop();
      expect(await back()).toMatchObject({ tablesLeft: [], saved: 1, leftovers: [] });
      expect(await inD1()).toEqual(await usage());
    });

    test("the switch waits until everything is copied and compared", async () => {
      await addUsage(1, "a");
      expect(await finish()).toBe(false);
      await listForeignKeys();
      // It leaves the copier alone until it's ready, and then doesn't wait for it.
      const hold = () =>
        query("update d1_copy.state set holder = 'old', held_until = $1", [Date.now() + 9e4]);
      const refuses = async () => {
        await hold();
        expect(await finish()).toBe(false);
        expect(await query("select holder from d1_copy.state")).toEqual([{ holder: "old" }]);
        await query("update d1_copy.state set held_until = 0");
      };
      await copy();
      await refuses();
      env.APP_DATABASE_COPY = "closing";
      await copy();
      await query("update d1_copy.progress set done_at = null where table_name = 'job_type'");
      await refuses();
      await copy();
      await query("update d1_copy.progress set columns = 'id' where table_name = 'job_type'");
      await refuses();
      await copy();
      await d1("drop trigger postgres_copy_job_type_insert");
      await refuses();
      await copy();
      await hold();
      expect(await finish()).toBe(true);
    });

    test("a request leaves D1 alone while another one finishes the copy", async () => {
      await close();
      const until = Date.now() + 500;
      await query("update d1_copy.state set holder = 'finish other', held_until = $1", [until]);
      const asked: number[] = [];
      const DB = {
        prepare: (sql: string) => {
          asked.push(Date.now());
          return env.DB.prepare(sql);
        },
      } as D1Database;
      expect(await finishCopy({ ...env, DB } as Env)).toBe(true);
      expect(asked[0]).toBeGreaterThan(until);
    });

    test("an early switch goes on copying to Postgres first", async () => {
      await addUsage(1, "a");
      await listForeignKeys();
      expect(await back()).toMatchObject({ to: "postgres", tablesLeft: [] });
      expect(await usage()).toHaveLength(1);
      expect(await finish()).toBe(true);
      await oldWorkersStop();
      expect(await back()).toMatchObject({ to: "d1", tablesLeft: [], saved: 0, deleted: 0 });
    });

    test("D1 takes writes again when the switch fails", async () => {
      await addUsage(1, "a");
      await close();
      await query("insert into app_migrations.foreign_key values ('alter table nothing')");
      await expect(finish()).rejects.toThrow();
      await d1("update actions_usage set quantity = 2");
      await query("delete from app_migrations.foreign_key where sql = 'alter table nothing'");
      // As if that try had stopped halfway.
      await d1(stopD1("before"));
      expect(await finish()).toBe(true);
      expect(await usage()).toMatchObject([{ quantity: 2 }]);
    });

    test("goes back to copying to Postgres only once D1 has everything", async () => {
      await addUsage(1, "a");
      await switchOver();
      await query("update actions_usage set quantity = 3");
      await dropForeignKeys();
      await expect(copy()).rejects.toThrow('"pending":1');
      // The app may have written to D1 by now, so going on needs someone to look.
      await expect(back()).rejects.toThrow("The app moved to the other database and back");
      await query("update d1_copy.state set refused_to = null");
      await back();
      await copy();
      await d1("update actions_usage set quantity = 4");
      await copy();
      expect(await usage()).toMatchObject([{ quantity: 4 }]);
      expect(await query("select to_regclass('d1_changes.list') as list")).toEqual([
        { list: null },
      ]);
    });

    describe("going back to D1", () => {
      const goBack = () => finishCopyBack(env);
      const foreignKeys = async () =>
        (await query("select count(*)::int as keys from pg_constraint where contype = 'f'"))[0]
          .keys;

      test("copies the last changes, and then the switch can be made again", async () => {
        await addUsage(1, "a");
        await switchOver();
        await query("update actions_usage set quantity = 3");
        await query("insert into actions_usage select 9, 1, 1, 'r', 'b', 'u', 0, 0, 0, 0, 0");
        // The app's first query on D1 waits for them.
        const { DB } = withAppDatabase({ ...env, APP_DATABASE: "d1" });
        const { results } = await DB.withSession("first-unconstrained")
          .prepare("select id, quantity from actions_usage where id > ? order by id")
          .bind(0)
          .all();
        expect(results).toEqual([
          { id: 1, quantity: 3 },
          { id: 9, quantity: 0 },
        ]);
        await DB.batch([DB.prepare("update actions_usage set quantity = 4 where id = ?").bind(9)]);
        // Workers from before can't write to Postgres, and their copier changes nothing.
        await expect(query("update actions_usage set quantity = 7")).rejects.toThrow(
          "transient issue",
        );
        expect(await back()).toBeNull();
        expect(await finish()).toBe(false);
        expect(await copy()).toBeNull();
        await oldWorkersStop();
        expect(await copy()).toMatchObject({ tablesLeft: [], leftovers: [], saved: 1 });
        expect(await usage()).toMatchObject([{ quantity: 3 }, { quantity: 4 }]);
        expect(await foreignKeys()).toBe(0);
        expect(await finish()).toBe(true);
        expect(await foreignKeys()).toBe(postgresSchema().foreignKeys.length);
      });

      test("waits until every table is compared again after the switch", async () => {
        await close();
        expect(await finish()).toBe(true);
        expect(await goBack()).toBe(false);
        // The copier goes on, once D1 takes writes again.
        const early = () => copyAppDatabase({ ...env, APP_DATABASE: "d1" }, FAST);
        expect(await early()).toBeNull();
        await oldWorkersStop();
        expect(await early()).toMatchObject({ to: "d1", tablesLeft: [] });
        expect(await goBack()).toBe(true);
      });

      test("Postgres takes writes again when it fails", async () => {
        await addUsage(1, "a");
        await switchOver();
        await query("update actions_usage set quantity = 5");
        const { DB } = env;
        await d1(
          "create trigger refuse before insert on actions_usage begin select raise(abort, 'no'); end",
        );
        await expect(goBack()).rejects.toThrow("no");
        await query("update actions_usage set quantity = 6");
        await DB.prepare("drop trigger refuse").run();
        // As if that try had stopped halfway.
        await query(STOP_POSTGRES);
        await expect(query("update actions_usage set quantity = 7")).rejects.toThrow(
          "moving to D1",
        );
        await back();
        await query("update actions_usage set quantity = 8");
        expect(await goBack()).toBe(true);
        expect(await inD1()).toMatchObject([{ quantity: 8 }]);
      });

      test("refuses when D1 may have newer rows, or was never a copy", async () => {
        await addUsage(1, "a");
        await switchOver();
        await query("update actions_usage set quantity = 5");
        // Unset while Postgres still had changes to copy, so the app writes to D1 again.
        await expect(copy()).rejects.toThrow("Add foreign keys after copying");
        await d1("update actions_usage set quantity = 6");
        expect(await goBack()).toBe(false);
        expect(await inD1()).toMatchObject([{ quantity: 6 }]);
        await query("drop schema d1_copy cascade");
        expect(await goBack()).toBe(false);
      });

      test("an older run can't undo what a newer one saved", async () => {
        await addUsage(1, "a");
        await switchOver();
        await query("update actions_usage set quantity = 5");
        const { DB } = env;
        // The older run has read the row, and sends it only after a newer one has saved the next change.
        env.DB = new Proxy(DB, {
          get(target, name) {
            if (name !== "batch") return Reflect.get(target, name).bind(target);
            return async (statements: D1PreparedStatement[]) => {
              if (statements.length > 3) {
                await target.prepare("update postgres_copy_run set runs = runs + 1").run();
                await target.prepare("update actions_usage set quantity = 6").run();
              }
              return target.batch(statements);
            };
          },
        });
        expect(await back()).toBeNull();
        expect(await inD1()).toMatchObject([{ quantity: 6 }]);
      });
    });

    test("copies everything again when D1 was emptied or restored", async () => {
      await addUsage(1, "a");
      await switchOver();
      await back();
      await d1("delete from actions_usage");
      await d1("update postgres_copy_run set runs = 1");
      await back();
      expect(await inD1()).toEqual(await usage());
    });

    describe("after a reset", () => {
      // What staging's reset does: D1 is dropped and migrated again, then Postgres.
      const resetD1 = async () => void (env.DB = (await createTestEnv()).DB);
      const resetPostgres = async () => {
        await query("drop schema d1_copy cascade; drop schema if exists d1_changes cascade");
        await query(`truncate ${TABLES.map(({ name }) => `"${name}"`).join()} cascade`);
        await dropForeignKeys();
      };
      const addToPostgres = () =>
        query(
          "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 7, 'org', 'Organization', 0, 0)",
        );
      const installations = () => inD1("github_installation", "id");

      test("of both, copying back starts from nothing", async () => {
        await switchOver();
        await resetD1();
        await resetPostgres();
        await addToPostgres();
        expect(await back()).toMatchObject({ tablesLeft: [], leftovers: [] });
        expect(await installations()).toEqual([{ id: 7 }]);
      });

      test("of D1 only, everything is copied back again", async () => {
        await switchOver();
        await resetD1();
        expect(await back()).toMatchObject({ tablesLeft: [], leftovers: [] });
        expect(await installations()).toEqual([{ id: 1 }]);
      });

      test("of Postgres only, D1's rows are copied to it before the app goes on", async () => {
        await switchOver();
        await resetPostgres();
        expect(await back()).toMatchObject({ to: "postgres", tablesLeft: [] });
        expect(await finish()).toBe(true);
        expect(await query("select id from github_installation")).toEqual([{ id: 1 }]);
        expect(await installations()).toEqual([{ id: 1 }]);
      });

      test("while the app is on D1, everything is copied to Postgres again", async () => {
        await copy();
        await resetD1();
        await addInstallation(3);
        await copy();
        expect(await query("select id from github_installation")).toEqual([{ id: 3 }]);
        await resetPostgres();
        await copy();
        expect(await query("select id from github_installation")).toEqual([{ id: 3 }]);
      });
    });

    test("finds D1's rows by key, with statistics as old as production's", async () => {
      await switchOver();
      const { DB } = env;
      await oldStatistics();
      const { d1: recorded, queries } = recordPrimaryQueries(DB);
      env.DB = recorded;
      for (const table of TABLES) {
        await query("insert into d1_copy.leftover values ($1, $2, '', 0)", [
          table.name,
          JSON.stringify(table.key.map(() => 1)),
        ]);
        await query("update d1_copy.progress set position = $2 where table_name = $1", [
          table.name,
          JSON.stringify(table.key.map(() => 1)),
        ]);
      }
      await back();
      const lookups = queries.filter((sql) =>
        /^(delete from(?!.*rowid in)|select).*json_each/s.test(sql),
      );
      // Its page and its listed row, except that the one installation is still there.
      expect(lookups).toHaveLength(TABLES.length * 2 - 1);
      await expectNoScans(DB, lookups);
    });
  });
});

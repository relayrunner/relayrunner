import { describe, expect, test } from "vitest";
import { overloadedD1, recordPrimaryQueries } from "../testing-d1.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { CHANGES, TABLES, triggersOf } from "./tables.ts";
import {
  env,
  query,
  d1,
  copy,
  addInstallation,
  addUsage,
  usage,
  oldStatistics,
  expectNoScans,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("resuming the copy to Postgres", () => {
  setupCopy();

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
});

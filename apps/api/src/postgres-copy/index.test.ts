import { readFileSync } from "node:fs";
import { parseJsonc } from "../../scripts/container-images.ts";
import { describe, expect, test } from "vitest";
import { createTestEnv, onPostgres } from "../testing.ts";
import { CHANGES, TABLES, TRACKED } from "./tables.ts";
import {
  env,
  query,
  d1,
  copy,
  addRepository,
  addUsage,
  usage,
  names,
  setupCopy,
} from "../testing-postgres-copy.ts";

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
  setupCopy();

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
    await query("update d1_copy.progress set done_at = 1");
    await copy();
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
    await query("update d1_copy.progress set done_at = 1");
    await copy();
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
});

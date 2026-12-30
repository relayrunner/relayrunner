import { describe, expect, test, vi } from "vitest";
import { overloadedD1 } from "../testing-d1.ts";
import { onPostgres } from "../testing.ts";
import { deletesUnder, TABLES } from "./tables.ts";
import {
  NOW,
  env,
  query,
  d1,
  addRepository,
  addUsage,
  usage,
  oldStatistics,
  back,
  again,
  inD1,
  switchOver,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("copying back to D1", () => {
  setupCopy();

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
});

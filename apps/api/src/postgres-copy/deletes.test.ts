import { describe, expect, test } from "vitest";
import { onPostgres } from "../testing.ts";
import { deletesUnder, TABLES } from "./tables.ts";
import {
  NOW,
  env,
  query,
  d1,
  addUsage,
  usage,
  oldStatistics,
  back,
  inD1,
  switchOver,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("copying deletes to D1", () => {
  setupCopy();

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
});

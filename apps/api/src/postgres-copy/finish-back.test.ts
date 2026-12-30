import { describe, expect, test } from "vitest";
import { recordPrimaryQueries } from "../testing-d1.ts";
import { postgresSchema } from "../../scripts/postgres-schema.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { withAppDatabase } from "../db/connect.ts";
import { finishCopyBack } from "./finish-back.ts";
import { copyAppDatabase } from "./index.ts";
import { STOP_POSTGRES, TABLES } from "./tables.ts";
import {
  FAST,
  env,
  query,
  d1,
  copy,
  addInstallation,
  addUsage,
  usage,
  oldStatistics,
  expectNoScans,
  back,
  inD1,
  finish,
  close,
  dropForeignKeys,
  oldWorkersStop,
  switchOver,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("switching back to D1", () => {
  setupCopy();

  const goBack = () => finishCopyBack(env);
  const foreignKeys = async () =>
    (await query("select count(*)::int as keys from pg_constraint where contype = 'f'"))[0].keys;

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
    await expect(query("update actions_usage set quantity = 7")).rejects.toThrow("transient issue");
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
    await expect(query("update actions_usage set quantity = 7")).rejects.toThrow("moving to D1");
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

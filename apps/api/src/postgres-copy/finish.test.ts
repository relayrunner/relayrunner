import { describe, expect, test } from "vitest";
import type { Env } from "../env.ts";
import { postgresSchema } from "../../scripts/postgres-schema.ts";
import { onPostgres } from "../testing.ts";
import { finishCopy } from "./finish.ts";
import { stopD1 } from "./tables.ts";
import {
  env,
  query,
  d1,
  copy,
  addUsage,
  usage,
  back,
  inD1,
  finish,
  listForeignKeys,
  close,
  dropForeignKeys,
  oldWorkersStop,
  switchOver,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("switching to Postgres", () => {
  setupCopy();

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
    expect(await query("select to_regclass('d1_changes.list') as list")).toEqual([{ list: null }]);
  });
});

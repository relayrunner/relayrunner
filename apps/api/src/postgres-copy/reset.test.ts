import { describe, expect, test } from "vitest";
import { createTestEnv, onPostgres } from "../testing.ts";
import { TABLES } from "./tables.ts";
import {
  env,
  query,
  d1,
  copy,
  addInstallation,
  addUsage,
  usage,
  back,
  inD1,
  finish,
  dropForeignKeys,
  switchOver,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("copying after a database reset", () => {
  setupCopy();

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
});

import { describe, expect, test } from "vitest";
import { overloadedD1 } from "../testing-d1.ts";
import { createTestEnv, onPostgres } from "../testing.ts";
import { CHANGES } from "./tables.ts";
import {
  env,
  query,
  d1,
  copy,
  addInstallation,
  addUsage,
  usage,
  setupCopy,
} from "../testing-postgres-copy.ts";

describe.skipIf(onPostgres)("recovering an interrupted copy", () => {
  setupCopy();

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
});

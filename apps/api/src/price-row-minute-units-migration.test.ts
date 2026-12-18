import { expect, test } from "vitest";
import * as testing from "./testing.ts";

// The migration that moves the mock's hour-priced rows to the same prices a minute.
const MIGRATION = "20261218180000_price_row_minute_units.sql";

test("moves the mock's hour prices to the same prices a minute, and leaves the rest alone", async () => {
  const env = await testing.createTestEnv({ before: MIGRATION });
  const insert = (id: string, unit: string, price: string) =>
    env.DB.prepare(
      `insert into price_row values (?, 'mock', 'r', 'machine', 'fixed', ?, ?, 60, 1, null, '{}', 0)`,
    ).bind(id, unit, price);
  await env.DB.batch([
    insert("two", "machine_hour", "0.216"),
    insert("four", "machine_hour", "0.396"),
    insert("second", "machine_second", "0.00006"),
  ]);
  await testing.applyMigration(env, MIGRATION);
  const { results } = await env.DB.prepare(
    `select id, unit, price_usd from price_row where id not like 'prw_%' order by id`,
  ).all();
  expect(results).toEqual([
    { id: "four", unit: "machine_minute", price_usd: "0.0066" },
    { id: "second", unit: "machine_second", price_usd: "0.00006" },
    { id: "two", unit: "machine_minute", price_usd: "0.0036" },
  ]);
});

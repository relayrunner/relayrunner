import { expect, test } from "vitest";
import * as testing from "./testing.ts";

// The migration that adds read times and a tier column to provider_listed_price.
const MIGRATION = "20261218230000_listed_price_reads.sql";

test("copies each listed price's tier out of its entry and leaves it unread by the check", async () => {
  const env = await testing.createTestEnv({ before: MIGRATION });
  const listed = (id: string, entry: Record<string, unknown>) =>
    env.DB.prepare(
      `insert into provider_listed_price values (?, 'mock', ?, 'machine', 'fixed', 'machine_minute',
         '0.0036', 0, 1, null, ?, 5)`,
    ).bind(id, id, JSON.stringify(entry));
  await env.DB.batch([
    listed("lpr_standard", { price_usd: "0.0036" }),
    listed("lpr_flex", { price_usd: "0.0018", tier: "flex" }),
  ]);
  await testing.applyMigration(env, MIGRATION);

  const { results } = await env.DB.prepare(
    "select id, tier, last_read_at from provider_listed_price where id in ('lpr_standard', 'lpr_flex') order by id",
  ).all();
  expect(results).toEqual([
    { id: "lpr_flex", tier: "flex", last_read_at: null },
    { id: "lpr_standard", tier: null, last_read_at: null },
  ]);
  const check = await env.DB.prepare("select prices_read_at from price_check").all();
  expect(check.results).toEqual([]);
});

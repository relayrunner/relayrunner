import { expect, test } from "vitest";
import * as testing from "./testing.ts";

// The migration that stamps a price-file row on each Provider API lease.
const MIGRATION = "20261217230000_runner_request_price.sql";

test("fills in the mock's price for leases from before, and leaves others unpriced", async () => {
  const env = await testing.createTestEnv({ before: MIGRATION });
  const insert = (id: string, provider: string, rate: string | null) =>
    env.DB.prepare(
      `insert into runner_request (request_id, provider, workspace_id, repository_id, repo, run_id,
         run_attempt, label, cpus, memory_gb, max_runtime_seconds, customer, state, rate,
         requested_at, updated_at)
       values (?, ?, 'w', 1, 'a/b', 1, 1, 'l', 2, 4, 3600, 'c', 'ended', ?, 0, 0)`,
    ).bind(id, provider, rate);
  await env.DB.batch([
    insert("two", "mock", "mock-2vcpu-linux"),
    insert("four", "mock", "mock-4vcpu-linux"),
    insert("refused", "mock", null),
    insert("other", "luxor", "mock-2vcpu-linux"),
  ]);
  await testing.applyMigration(env, MIGRATION);
  const { results } = await env.DB.prepare(
    `select request_id, price_usd, price_unit, minimum_seconds, increment_seconds
       from runner_request order by request_id`,
  ).all();
  expect(results).toEqual([
    {
      request_id: "four",
      price_usd: "0.396",
      price_unit: "machine_hour",
      minimum_seconds: 60,
      increment_seconds: 1,
    },
    {
      request_id: "other",
      price_usd: null,
      price_unit: null,
      minimum_seconds: null,
      increment_seconds: null,
    },
    {
      request_id: "refused",
      price_usd: null,
      price_unit: null,
      minimum_seconds: null,
      increment_seconds: null,
    },
    {
      request_id: "two",
      price_usd: "0.216",
      price_unit: "machine_hour",
      minimum_seconds: 60,
      increment_seconds: 1,
    },
  ]);
});

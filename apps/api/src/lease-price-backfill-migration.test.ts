import { expect, test } from "vitest";
import * as testing from "./testing.ts";

// The migration that links leases from before lease_price to the mock's price rows.
const MIGRATION = "20261218000000_lease_price_backfill.sql";

test("links the mock's leases from before to its price rows, and leaves the rest alone", async () => {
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
    insert("linked", "mock", "mock-2vcpu-linux"),
    env.DB.prepare(
      `insert into price_row values ('prw_new', 'mock', 'mock-2vcpu-linux', 'machine', 'fixed',
         'machine_hour', '0.24', 60, 1, null, '{}', 0)`,
    ),
    env.DB.prepare(`insert into lease_price values ('linked', 'machine', 'prw_new')`),
  ]);
  await testing.applyMigration(env, MIGRATION);
  const { results } = await env.DB.prepare(
    `select l.request_id, p.rate, p.price_usd, p.unit, p.minimum_seconds, p.increment_seconds
       from lease_price l join price_row p on p.id = l.price_row_id order by l.request_id`,
  ).all();
  const row = (request_id: string, rate: string, price_usd: string) => ({
    request_id,
    rate,
    price_usd,
    unit: "machine_hour",
    minimum_seconds: 60,
    increment_seconds: 1,
  });
  expect(results).toEqual([
    row("four", "mock-4vcpu-linux", "0.396"),
    row("linked", "mock-2vcpu-linux", "0.24"),
    row("two", "mock-2vcpu-linux", "0.216"),
  ]);
});

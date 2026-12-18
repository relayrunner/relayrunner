import { expect, test } from "vitest";
import * as testing from "./testing.ts";

// The migration that renames price_row to provider_listed_price and links purchases and receipts
// to it in place of their `rate` copies.
const MIGRATION = "20261218220000_provider_listed_price.sql";

test("moves price rows to listed prices, relinks leases, and names them on purchases and receipts", async () => {
  const env = await testing.createTestEnv({ before: MIGRATION });
  const request = (id: string) =>
    env.DB.prepare(
      `insert into runner_request (request_id, provider, workspace_id, repository_id, repo, run_id,
         run_attempt, label, cpus, memory_gb, max_runtime_seconds, customer, state, rate,
         requested_at, updated_at)
       values (?, 'mock', 'w', 1, 'a/b', 1, 1, 'l', 2, 4, 3600, 'c', 'ended', 'mock-2vcpu-linux', 0, 0)`,
    ).bind(id);
  const money = `(request_id, workspace_id, github_account_id, provider, rate, billed_seconds,
    micros_per_minute, amount_micros`;
  await env.DB.batch([
    request("linked"),
    request("unlinked"),
    env.DB.prepare(
      `insert into price_row values ('prw_abc', 'mock', 'mock-2vcpu-linux', 'machine', 'fixed',
         'machine_minute', '0.0036', 60, 1, null, '{"price_usd":"0.0036"}', 5)`,
    ),
    env.DB.prepare(`insert into lease_price values ('linked', 'machine', 'prw_abc')`),
    env.DB.prepare(
      `insert into purchase ${money}, took_job, accepted_at, created_at)
       values ('linked', 'w', 7, 'mock', 'mock-2vcpu-linux', 60, 3600, 3600, 1, 0, 0)`,
    ),
    env.DB.prepare(
      `insert into purchase ${money}, took_job, accepted_at, created_at)
       values ('unlinked', 'w', 7, 'mock', 'mock-2vcpu-linux', 60, 3600, 3600, 0, 0, 0)`,
    ),
    env.DB.prepare(
      `insert into receipt ${money}, accepted_at, created_at)
       values ('linked', 'w', 7, 'mock', 'mock-2vcpu-linux', 60, 3600, 3600, 0, 0)`,
    ),
  ]);
  await testing.applyMigration(env, MIGRATION);

  const all = async (sql: string) => (await env.DB.prepare(sql).all()).results;
  expect(
    await all(
      "select id, price_key, price_usd, entry, first_read_at, last_read_at from provider_listed_price where id not like 'lpr_backfill%'",
    ),
  ).toEqual([
    {
      id: "lpr_abc",
      price_key: "mock-2vcpu-linux",
      price_usd: "0.0036",
      entry: '{"price_usd":"0.0036"}',
      first_read_at: 5,
      last_read_at: null,
    },
  ]);
  expect(await all("select * from lease_price")).toEqual([
    { request_id: "linked", item: "machine", listed_price_id: "lpr_abc" },
  ]);
  expect(await all("select request_id, listed_price_id from purchase order by request_id")).toEqual(
    [
      { request_id: "linked", listed_price_id: "lpr_abc" },
      { request_id: "unlinked", listed_price_id: null },
    ],
  );
  expect(await all("select request_id, listed_price_id from receipt")).toEqual([
    { request_id: "linked", listed_price_id: "lpr_abc" },
  ]);
  const columns = async (table: string) =>
    (await all(`select name from pragma_table_info('${table}')`)).map((c) => c.name);
  for (const table of ["runner_request", "purchase", "receipt"])
    expect(await columns(table)).not.toContain("rate");
  expect(await columns("price_check")).toContain("prices_read_at");
  expect(await all("select name from sqlite_master where name = 'price_row'")).toEqual([]);
});

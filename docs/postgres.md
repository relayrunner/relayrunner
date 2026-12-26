# D1 and Postgres

The app is moving from D1 to Postgres. Until it has, the API's code runs on both, so the switch changes the database and nothing else. Production, staging and self-hosted copies all still use D1. The plan is in [#1388](https://github.com/relayrunner/relayrunner/issues/1388). Job history already has a Postgres copy of its own, described in [history-database.md](history-database.md).

## How it works

- [`src/db/postgres.ts`](../apps/api/src/db/postgres.ts) puts Postgres behind D1's API, so the app and Drizzle send it the same queries. It changes a query's text only where the two databases write the same thing differently, such as `?` and `$1`.
- [`src/db/postgres-functions.ts`](../apps/api/src/db/postgres-functions.ts) defines the SQLite functions the queries use, such as `json_each`, in Postgres.
- [`src/db/connect.ts`](../apps/api/src/db/connect.ts) picks the database. With the `APP_DATABASE` variable set to `postgres`, `env.DB` is Postgres, reached through the `APP_DB` Hyperdrive binding. Without it, `env.DB` is D1.
- [`scripts/postgres-schema.ts`](../apps/api/scripts/postgres-schema.ts) makes the Postgres tables from D1's migrations, so there's one schema to keep: `src/db/schema.ts`.

## Requests at the same time

D1 runs one query at a time, so a statement can check something and act on it, like placing a hold only when the balance covers it. Postgres runs queries side by side, and by default two such statements can both pass the check.

The layer keeps D1's promise. Every write, a single statement or a batch, is a `serializable` transaction: when two writes would end differently than one after the other, Postgres refuses one, and the layer runs it again. So:

- Put a check and the write that relies on it in one statement or one batch. Two separate queries aren't safe on either database.
- Every write to these tables has to go through the layer. Postgres only compares serializable transactions with each other.
- Keep writes short, and do long reads before them, as the job rollup does. A long write loses to the short ones around it and starts over.

## Trips to the database

Each wait for an answer is a trip, and between distant regions one takes 60 ms or more. A batch's statements share a trip, and so do reads that start together, as in a `Promise.all`. A write takes three: begin, its statements, and commit. The first and last stay separate on purpose. If a begin failed with statements already behind it, each would commit by itself, and with the commit already sent, a lost connection wouldn't say what was kept.

So a batch of six takes as long as one write, and six writes in a row take six times that. The client has to be opened with pg's `pipeline` option.

## Connections

Each request, queue batch and cron run gets a connection of its own, because a Worker can't share one between them. A Durable Object keeps one for everything it does, so extend `AppObject` ([`app-object.ts`](../apps/api/src/durable-objects/app-object.ts)), not `DurableObject`. The first query opens it, and it closes after a second without one, because an object with an open connection can't hibernate. Hyperdrive keeps the real connections to Postgres open, so opening one costs little.

A new handler or Workflow gets its `env` from `withAppDatabase`. The one from `cloudflare:workers` always has D1.

## Staging's database

Each staging deploy gets an `app` database ready on the server that holds staging's job history ([`scripts/app-postgres.ts`](../apps/api/scripts/app-postgres.ts)). It has D1's tables and indexes, and gets the foreign keys once staging runs on it. When D1's migrations change, the script drops the database and builds it again, so its rows have to be copied again too. Once staging runs on it, the script stops instead, because those rows are nowhere else.

## When Postgres goes away

A restart, a failover or a dropped connection lasts seconds, and `isRetryable` in [`src/db/errors.ts`](../apps/api/src/db/errors.ts) knows Postgres's and Hyperdrive's words for them. The layer opens a new connection, and the same retries as on D1 apply ([`src/db/retry.ts`](../apps/api/src/db/retry.ts)), for up to 8 minutes inside a pick.

Writes are retried too, which D1 never allows. Postgres keeps nothing until the commit, so a write that failed before it can run again. One that failed during the commit can't, because only the answer may have been lost.

## Copying the rows

Until the switch, a one-minute cron keeps a copy of every D1 table in Postgres ([`src/postgres-copy`](../apps/api/src/postgres-copy/copy.ts)). It runs only where `COPY_TO_POSTGRES` is `on`, `APP_DB` is bound and `APP_DATABASE` isn't `postgres`, which will be staging first.

- **Small tables** are read whole every five minutes, a page at a time.
- **Big tables**, the ones in `TRACKED` in [`tables.ts`](../apps/api/src/postgres-copy/tables.ts), are read whole once. After that, triggers in D1 write each changed row's key to `postgres_copy_change`, and the copier reads those rows again. It makes the triggers itself. When a migration rebuilds a table and drops them, it makes them again and copies that table from the start.
- **Only rows that differ are written**, so every pass is also a comparison. A big table's pass after the first should find nothing. When it does, `postgres_copy.missed` is logged and the rows are fixed.
- **It leaves room for everything else on D1.** It waits four times as long as each read took, and makes pages smaller when they're slow. When a read takes over a second or D1 turns one away, it stops for five minutes and logs `postgres_copy.paused`.

The Postgres database needs the tables, their primary keys and the C collation. It can't have foreign keys yet, because rows arrive in any order. The copier refuses to run otherwise.

Each run logs `postgres_copy.ran`. These should all be empty: `tablesLeft` (not copied yet), `leftovers` (rows Postgres refused, with why, tried again each run) and `missed`. Progress is in Postgres, in the `d1_copy` schema:

```sql
select * from d1_copy.progress;                    -- how far each table is, and what its last pass found
select * from d1_copy.leftover;                    -- the rows Postgres refused
update d1_copy.progress set done_at = null;        -- compare every table with D1 again
```

Before the switch: stop writes to D1, compare every table again, and wait until every `done_at` is later than that, and both `postgres_copy_change` and `d1_copy.leftover` are empty. Then set `APP_DATABASE`, which also stops the copier, and add the foreign keys. Nothing copies from Postgres back to D1 yet.

After restoring D1 to an earlier point, `drop schema d1_copy cascade` in Postgres, so everything is copied again.

To turn copying off for good, remove `COPY_TO_POSTGRES`, then drop the triggers (their names start with `postgres_copy_`) and `postgres_copy_change` in D1. Left alone, the list keeps growing.

D1's `meta.changes` counts the rows triggers write too, so on a big table it's double. Don't rely on it for more than a rough count.

## Writing SQL that runs on both

Queries built with Drizzle need no care. In SQL written by hand:

| Instead of                              | Write                                                 | Because                                                                 |
| --------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `id = value` from `json_each`           | `id = cast(value as bigint)`                          | Postgres reads everything out of JSON as text                           |
| `cast(x as integer)` for an id or time  | `cast(x as bigint)`                                   | `integer` is 32 bits in Postgres                                        |
| `cast(x as real)`                       | `cast(x as double precision)`                         | `real` is 32 bits in Postgres                                           |
| `a is b`, `a is not b`                  | `a is not distinct from b`, `a is distinct from b`    | Postgres takes `is` only before `null`, `true` and `false`              |
| `insert or ignore`, `insert or replace` | `on conflict do nothing`, `on conflict (…) do update` | SQLite only                                                             |
| `set n = n + excluded.n`                | `set n = my_table.n + excluded.n`                     | `n` could be either row's                                               |
| `cross join t on …`                     | `cross join t where …`                                | Postgres takes no `on` there                                            |
| `1` and `0` for a boolean column        | `true` and `false`                                    | Postgres doesn't mix them                                               |
| `as workspaceId`                        | `as "workspaceId"`                                    | Postgres lowercases a name without quotes                               |
| `user`                                  | `"user"`                                              | It's a keyword in Postgres                                              |
| `char(31)`, `printf(…)`                 | The character itself, or a bound value                | SQLite only                                                             |
| A column that isn't in `group by`       | `max(…)`, or `row_number()` to pick a row             | SQLite takes it from any row, and from the `max()` row when there's one |
| Grouping by an expression with a value  | `group by 3`, its place in the list                   | The value is bound twice, so Postgres sees two expressions              |

Two things don't fail but answer differently:

- Rows without an `order by` come back in another order.
- `like` ignores case in SQLite only, so lowercase what it matches.

## Running the tests on Postgres

Tests use an in-memory D1, unless `TEST_POSTGRES_URL` points at a server. Then each test gets its own database there. A run needs about 5 GB of disk and drops its databases at the end. Use a server with nothing else on it:

```sh
docker run --rm -d --name relayrunner-tests -p 5433:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18 \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=600
TEST_POSTGRES_URL=postgres://postgres@localhost:5433/postgres pnpm vitest run apps/api
```

CI does this once a day on `main`, and on pull requests that change the layer ([workflow](../.github/workflows/postgres-tests.yml)). A query that only D1 takes shows up there, not in the pull request that added it.

A few tests can't run on Postgres, such as ones that check SQLite's query plans. They're marked `test.skipIf(testing.onPostgres)`.

## Before the switch

- Create the database with `locale 'C'`, as the tests do, so text sorts and compares byte by byte like in D1. A server's own default is often English, where `test (a)` isn't between `test (` and `test )`. Queries that read a range of names or keys then find nothing. Set its `statement_timeout` and `idle_in_transaction_session_timeout` too, as staging's script does.
- Point staging's sync script (`scripts/staging-sync.ts`) at Postgres, and make the deploy stop when its database is behind D1's migrations. Today the script always writes to D1.
- Run the code that writes near the database. A write can lose to any other that lands during its trips, so long trips mean more reruns. In a local test at D1's busiest rate, with many writes to the same rows, the slowest 1% took 43 ms with 5 ms trips and 3.6 s with 65 ms ones. Queue, cron and Durable Object handlers run wherever Cloudflare puts them today.
- Check on staging that Hyperdrive takes several queries at once on one connection. Its docs don't say.
- Keep `synchronous_commit` on. With it off, a crash loses writes that were already answered.
- A Postgres index entry holds about 2,700 bytes. `job_timing_job_idx` has a job's workflow and name in it, and D1 takes names of any length, so a longer one would be refused. The job history's copy has the same index, and every name so far fits.
- Postgres picks its own indexes and join order, whatever `indexed by` and `cross join` say, and the tests that check for full table reads only run on SQLite. Check the plans of the queries on the big tables (`job_timing`, `workflow_run`, `route_decision`) against a full copy.

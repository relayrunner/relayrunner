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

Each wait for an answer is a trip, and between distant regions one takes 60 ms or more. Reads that start together share one, as in a `Promise.all`, and so do a batch's statements. The client has to be opened with pg's `pipeline` option.

- A single write takes one trip: begin, the statement and commit go out together.
- A batch takes two. It waits for the begin first, because if that failed with statements already behind it, each would commit by itself.

So a batch of six takes two trips, and six writes in a row take six.

## Connections

Each request, queue batch and cron run gets a connection of its own, because a Worker can't share one between them. A Durable Object keeps one for everything it does, so extend `AppObject` ([`app-object.ts`](../apps/api/src/durable-objects/app-object.ts)), not `DurableObject`. The first query opens it, and it closes after a second without one, because an object with an open connection can't hibernate. Hyperdrive keeps the real connections to Postgres open, so opening one costs little.

A new handler or Workflow gets its `env` from `withAppDatabase`. The one from `cloudflare:workers` always has D1.

## Staging's database

Each staging deploy gets an `app` database ready on the server that holds staging's job history ([`scripts/app-postgres.ts`](../apps/api/scripts/app-postgres.ts)). It has D1's tables and indexes, and gets the foreign keys once staging runs on it. It keeps the names of the migrations it has, and each deploy gives it the new ones ([`scripts/postgres-migrations.ts`](../apps/api/scripts/postgres-migrations.ts)). A deploy with a reset builds it again, and the sync script (`scripts/staging-sync.ts`) then writes there and not to D1.

## When Postgres goes away

A restart, a failover or a dropped connection lasts seconds, and `isRetryable` in [`src/db/errors.ts`](../apps/api/src/db/errors.ts) knows Postgres's and Hyperdrive's words for them. The layer opens a new connection, and the same retries as on D1 apply ([`src/db/retry.ts`](../apps/api/src/db/retry.ts)), for up to 8 minutes inside a pick.

A write is retried too when Postgres certainly didn't keep it: it never got a connection, or Postgres refused it because it was shutting down, starting up or only taking reads. When the connection is lost before the answer, the write may have been saved, because the commit goes out with it. That one isn't retried, as on D1.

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

## Migrations

Write a migration for D1 as before. Postgres gets the same change from it: new tables, columns and indexes, dropped ones, and plain `insert`, `update` and `delete` statements. For anything else, such as renaming a table or making it again to change a column, write the change for Postgres too, in `apps/api/migrations-postgres` under the same file name. Leave its foreign keys out, since the script adds the missing ones, and don't use `$$` bodies, since it splits the file at semicolons. `postgres-migrations.test.ts` fails until it's there, and checks that a migrated database has the same tables as a new one.

Two changes only reach a new database, so give an existing one the change by hand: one to the functions in `src/db/postgres-functions.ts`, and turning a column into a boolean or back in `schema.ts`, which D1 needs no migration for.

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
- Make staging's deploy stop when its database is behind D1's migrations, by taking `continue-on-error` off that step. Give production's database each merge's migrations too, next to D1's.
- Run the code that makes many queries near the database. Queue, cron and Durable Object handlers run wherever Cloudflare puts them, and each trip from there can take 60 ms or more. Conflicts between writes no longer depend on it: in a local test at D1's busiest rate, with many writes to the same rows and 65 ms trips, the slowest 1% took 136 ms and none ran again.
- Check on staging that Hyperdrive takes several queries at once on one connection. Its docs don't say.
- Keep `synchronous_commit` on. With it off, a crash loses writes that were already answered.
- A Postgres index entry holds about 2,700 bytes. `job_timing_job_idx` has a job's workflow and name in it, and D1 takes names of any length, so a longer one would be refused. The job history's copy has the same index, and every name so far fits.
- Postgres picks its own indexes and join order, whatever `indexed by` and `cross join` say, and the tests that check for full table reads only run on SQLite. Check the plans of the queries on the big tables (`job_timing`, `workflow_run`, `route_decision`) against a full copy.

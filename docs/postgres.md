# D1 and Postgres

The app moved from D1 to Postgres. Production and staging run on Postgres and copy every change back to D1, so they can go back. Self-hosted copies use D1. The API's code runs on both. The plan is in [#1388](https://github.com/relayrunner/relayrunner/issues/1388). Job history already has a Postgres copy of its own, described in [history-database.md](history-database.md).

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

Each wait for an answer is a trip, and between distant regions one takes 60 ms or more. Hyperdrive answers one query before it takes the next, so pg's `pipeline` option saves none there. A write or a batch still takes only one: [`one-trip.ts`](../apps/api/src/db/one-trip.ts) sends the begin, the statements and the commit to Postgres as one query.

So a batch of six takes one trip, and six writes in a row take six.

## Connections

Each request, queue batch and cron run gets connections of its own, because a Worker can't share one between them. A Durable Object keeps them for everything it does, so extend `AppObject` ([`app-object.ts`](../apps/api/src/durable-objects/app-object.ts)), not `DurableObject`. The first query opens one, and they close after a second without a query, because an object with an open connection can't hibernate. Queries that go out together each get one, up to 5 in all, because Hyperdrive answers one query before it takes the next. Don't count on two queries running in the order they were sent, unless the first was awaited. Hyperdrive keeps the real connections to Postgres open, so opening one costs little.

The server has room for few of those: PlanetScale's smallest sizes allow 25 (`max_connections`), and its own services and the reserved ones take about 11. Beyond that it refuses queries, and also the scripts that migrate it. Together, the limits of all Hyperdrive configurations on a server have to leave some free. `app-postgres.ts` logs how many are allowed and open.

A new handler or Workflow gets its `env` from `withAppDatabase`. The one from `cloudflare:workers` always has D1.

## The database

[`scripts/app-postgres.ts`](../apps/api/scripts/app-postgres.ts) gets the `app` database ready, on the server that holds the job history. Each staging deploy runs it for staging, and a merge that changes the migrations or `wrangler.jsonc` runs it for production. It makes D1's tables and indexes, keeps the names of the migrations the database has, and gives it the new ones ([`scripts/postgres-migrations.ts`](../apps/api/scripts/postgres-migrations.ts)). Foreign keys come once the copy from D1 has finished, because until then rows arrive in any order.

A staging deploy with a reset builds the database again, and the sync script (`scripts/staging-sync.ts`) then writes there and not to D1. Production's is made once, with `--create`, and can't be reset.

## Compare PlanetScale utilization across releases

Use the [comparison script](../scripts/planetscale-reads.mjs) with a [service token](https://planetscale.com/docs/api/service-tokens) scoped to `read_branch` for the database. Load `PLANETSCALE_SERVICE_TOKEN_ID` and `PLANETSCALE_SERVICE_TOKEN` into your shell from your secret manager. The script makes two read-only [branch metrics requests](https://planetscale.com/docs/api/reference/get_branch_metrics). It runs no SQL and needs no data collection before the deploy.

Choose the same hours on comparable traffic days. Start the second window after the migration, Worker rollout and cache warmup. The two UTC start times below are examples. Pass the PlanetScale organization and database names from the dashboard. The Postgres database named `app` shares a PlanetScale branch with history.

```sh
node scripts/planetscale-reads.mjs --org "$ORG" --database "$DATABASE" --branch main \
  --before 2026-12-14T12:00:00Z --after 2026-12-21T12:00:00Z --hours 24
```

Start with one completed hour to catch regressions, then repeat with 24 hours to include the daily rebuild. Use `--json` to save a comparison alongside the deployed revision. The script compares sample means in the API's units for each set of labels. The samples column shows before/after counts. A dash means the baseline was zero or coverage differed or was incomplete. A missing series has a null mean. The latency row averages interval p95s. It cannot give the p95 of the entire day.

- Compare primary CPU and IOPS alongside query volume, blocks read, cache hits, latency and errors. A drop in cache hits can mean the database touched fewer pages. Compare job throughput from the hourly `history.compared` logs too. A quieter workload can lower all these numbers.
- In [Insights](https://planetscale.com/changelog/postgres-cpu-io-timing), compare the same windows by query pattern and database. Check calls, CPU time per call and total CPU time. Track the old and new SQL together. For the queue sweeps look for `workflow_job` and queued status. For reports check the job detail join, filtered Signals, hourly routing counts and workflow-run summaries. Use `history.report_read` to check calls per Performance request.
- If branch utilization falls while errors rise or processed jobs fall, investigate routing, queue backlog and history copy lag before claiming savings. A changed instance size, failover or overlapping deployment also complicates attribution.

## When Postgres goes away

A restart, a failover or a dropped connection lasts seconds, and `isRetryable` in [`src/db/errors.ts`](../apps/api/src/db/errors.ts) knows Postgres's and Hyperdrive's words for them. The layer opens a new connection, and the same retries as on D1 apply ([`src/db/retry.ts`](../apps/api/src/db/retry.ts)), for up to 8 minutes inside a pick.

A write is retried too when Postgres certainly didn't keep it: it never got a connection, or Postgres refused it because it was shutting down, starting up or only taking reads. When the connection is lost before the answer, the write may have been saved, because the commit goes out with it. That one isn't retried, as on D1.

## Copying the rows

Where `APP_DATABASE_COPY` is `on` or `closing` and `APP_DB` is bound, a one-minute cron keeps the database the app isn't on a copy of the one it is on ([`src/postgres-copy`](../apps/api/src/postgres-copy/index.ts)). Until the switch it copies D1 to Postgres. Once `APP_DATABASE` is `postgres` it copies Postgres back to D1, so the switch can be undone without losing anything.

Both ways work alike:

- **Every table is read whole once**, a page at a time in key order. After that, triggers list each changed row's key, and the copier reads those rows again. The copier makes the triggers itself. When a table's triggers are gone, for example because a migration rebuilt it, it makes them again and reads that table from the start. It also does that when a table got a new column.
- **Only rows that differ are written**, so every pass is also a comparison. After a table's first pass, another should find nothing. When it does, `postgres_copy.missed` is logged and the rows are fixed.
- **It turns around only when the copy is finished**, because rows still left would be deleted. After setting `APP_DATABASE` too early, it goes on copying the same way and the app waits. After unsetting it too early, it logs an error and changes nothing.

What differs:

- **To Postgres**, only big tables have triggers, the ones in `TRACKED` in [`tables.ts`](../apps/api/src/postgres-copy/tables.ts). Small ones are read whole every five minutes, which costs D1 less. The copier leaves room for everything else on D1: it waits four times as long as each read took, and makes pages smaller when they're slow. When two reads in a row take over a second, or D1 turns one away, it stops for five minutes and logs `postgres_copy.paused`.
- **To D1**, every table has triggers, which write to `d1_changes.list` in Postgres. Nothing else uses D1 by then, so the copier goes faster.

The Postgres database needs the tables, their primary keys and the C collation. While D1 is copied to it, it can't have foreign keys, because rows arrive in any order.

Each run logs `postgres_copy.ran`. These should all be empty: `tablesLeft` (not copied yet, or not compared again yet), `leftovers` (rows the other database refused, with why, tried again each run) and `missed`. Progress is in Postgres, in the `d1_copy` schema:

```sql
select * from d1_copy.progress;                    -- how far each table is, and what its last pass found
select * from d1_copy.leftover;                    -- the rows the other database refused
update d1_copy.progress set position = null, done_at = null, rows = 0, differed = 0; -- compare every table again
```

### Switching, and going back

To switch to Postgres:

1. Some hours before, set `APP_DATABASE_COPY` to `closing` and deploy. D1 then lists the changes to small tables too, and the copier compares every table again. Without this it refuses to turn around, because a small table's last changes could be missing.
2. Once `postgres_copy.ran` shows no `tablesLeft`, `leftovers` or `missed`, set `APP_DATABASE` to `postgres`. Deploy no migration with it. One that adds a column or makes a table again has that table copied again, and the app waits for that.

The rest happens by itself, in about a second. [`finishCopy`](../apps/api/src/postgres-copy/finish.ts) runs before the app goes on in Postgres. It has D1 refuse writes, copies the last changes, adds the foreign keys that `app-postgres.ts` listed in `app_migrations.foreign_key`, and has triggers list Postgres's changes for D1. Then it logs `postgres_copy.finished`. The new keys don't check the rows that are already there: `app-postgres` with `--finished` waits for the copy and does that. If the copy isn't ready, it logs why as `postgres_copy.unready`, and the copier goes on copying to Postgres until it is. If a step fails, D1 takes writes again.

D1 goes on refusing writes for 15 minutes, because Workers from before the switch can run that long and nobody would see what they write there. Copying back starts after that. Its first pass reads every table, and until `tablesLeft` is empty again, going back loses writes. To go back in those 15 minutes anyway, also drop the trigger on D1 whose name starts with `postgres_copy_stop_`, and run `update d1_copy.state set paused_until = 0` in Postgres. Don't deploy a D1 migration that changes rows in that time either, because it would be refused.

To go back to D1:

1. Check that the last `postgres_copy.ran` shows no `tablesLeft`, `leftovers` or `missed`. After the switch that takes 15 minutes and one pass over every table.
2. Set `APP_DATABASE` to `d1` and deploy, without a migration. Until Cloudflare has replaced the Workers from before, a request that reaches a new isolate of one fails. That took 7 to 37 seconds on staging.
3. 15 minutes after `postgres_copy.finished`, unset `APP_DATABASE` and deploy. Until then each new isolate asks Postgres before its first query, so D1 is only up when Postgres is. Always do this before the next switch to Postgres. Otherwise requests fail in the same way then, and a Worker with `d1` left over could take the app back.

[`finishCopyBack`](../apps/api/src/postgres-copy/finish-back.ts) does the rest before the app goes on in D1. It copies most of the last changes, has Postgres refuse writes, copies the ones left, drops the foreign keys, and logs `postgres_copy.finished`. If the copy isn't ready, it logs `postgres_copy.unready`, the app waits, and the copier goes on. Postgres refuses writes from the Workers of before for 15 minutes. Then the copier starts copying D1 to Postgres from the beginning, so the switch can be made again the same way as the first time.

If Postgres is down and can't be waited for, unset `APP_DATABASE` instead. The app is on D1 at once, without what Postgres got since the copier's last run, a minute at most when all is well. The copier then stops with an error, so nothing in Postgres is lost.

If the app moves to the other database and back before the copier turned around, the copier stops with an error, because rows written in between are only in the database the app left. Copy over by hand what's worth keeping, then run `update d1_copy.state set refused_to = null`. The next pass deletes the rest.

After a reset that empties both databases, the copier starts again by itself, whichever one the app is on. It also does when only the copy was emptied. If Postgres was emptied while the app is on it, D1's rows are copied to it before the app goes on.

A row stays in `leftover` when two rows of a table that others point at, such as `workspace`, swapped a unique value. Give one of them another value for a minute.

While the way back is open, a migration has to reach both databases. The copier stops at a column that only one of them has.

After restoring D1 to an earlier point while the app is on it, `drop schema d1_copy cascade` in Postgres, so everything is copied again.

To stop copying for good, remove `APP_DATABASE_COPY`. Then `drop schema d1_changes cascade` in Postgres, or in D1 drop the triggers whose names start with `postgres_copy_`, `postgres_copy_change` and `postgres_copy_run`. Left alone, the list keeps growing.

D1's `meta.changes` counts the rows triggers write too, so on a big table it's double while D1 is copied. Don't rely on it for more than a rough count.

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

Postgres can't look up `is not distinct from` in an index. On a big table, use `=` where the value is known, and `is null` in a query of its own.

Two things don't fail but answer differently:

- Rows without an `order by` come back in another order.
- `like` ignores case in SQLite only, so lowercase what it matches.

## Migrations

Write a migration for D1 as before. Postgres gets the same change from it: new tables, columns and indexes, dropped ones, and plain `insert`, `update` and `delete` statements. For anything else, such as renaming a table or making it again to change a column, write the change for Postgres too, in `apps/api/migrations-postgres` under the same file name. Leave its foreign keys out, since the script adds the missing ones, and don't use `$$` bodies, since it splits the file at semicolons. `postgres-migrations.test.ts` fails until it's there, and checks that a migrated database has the same tables as a new one.

Each deploy also replaces the functions in `src/db/postgres-functions.ts`. Two changes only reach a new database, so give an existing one the change by hand: a new or changed operator, aggregate or list of arguments in that file, and turning a column into a boolean or back in `schema.ts`, which D1 needs no migration for.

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

- Make production's database: run the workflow "Apply D1 migrations" by hand with `create`. From then on each merge's migrations go to both databases.
- Run the code that makes many queries near the database. API requests do (`placement` in `wrangler.jsonc`), and so do GitHub webhooks, which their queue's consumer sends to the same Worker as requests ([`webhook-handoff.ts`](../apps/api/src/ingest/webhook-handoff.ts)). Other queues, crons and Durable Objects run wherever Cloudflare puts them, and each trip from there can take 60 ms or more. Conflicts between writes no longer depend on it: in a local test at D1's busiest rate, with many writes to the same rows and 65 ms trips, the slowest 1% took 136 ms and none ran again.
- Raise `max_connections` in PlanetScale (Clusters, then Parameters), so the app, the job history and the scripts all fit. The server restarts for it.
- Keep `synchronous_commit` on. With it off, a crash loses writes that were already answered.
- A Postgres index entry holds about 2,700 bytes. `job_timing_job_idx` has a job's workflow and name in it, and D1 takes names of any length, so a longer one would be refused. The job history's copy has the same index, and every name so far fits.
- Postgres picks its own indexes and join order, whatever `indexed by` and `cross join` say, and the tests that check for full table reads only run on SQLite. Check the plans of the queries on the big tables (`job_timing`, `workflow_run`, `route_decision`) against a full copy.

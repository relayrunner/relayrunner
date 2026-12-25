# History database

Job history is moving from D1 to a Postgres database on PlanetScale, reached through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/). The plan and its steps are in [#1388](https://github.com/relayrunner/relayrunner/issues/1388). Production and staging each have a database. Everything is still written to D1 and read from it, and each change is copied to Postgres as well.

## Tables

[`src/history/schema.ts`](../apps/api/src/history/schema.ts) has a copy of each D1 table that holds finished jobs, runs, routing decisions and activity, with the same names and columns. A test fails when the two differ, so change both together:

```sh
pnpm --filter @relayrunner/api db:generate --name <what_changed>       # D1
pnpm --filter @relayrunner/api history:generate --name <what_changed>  # Postgres
```

The daily summary tables aren't here yet. They're added when the reports that read them move.

## Copying changes

D1 and Postgres can't share a transaction, so a change is written to D1 first and copied after:

1. Code that writes, changes or deletes a row in one of these tables calls `copyToHistory({ jobTiming: [id] })` from [`src/history/copy-queue.ts`](../apps/api/src/history/copy-queue.ts) after the write. That puts the row's id on the `history-copy` queue, and nothing else. It never throws, and does nothing where `HISTORY_COPY` isn't bound.
2. The consumer in [`src/history/copy.ts`](../apps/api/src/history/copy.ts) takes a lock in Postgres, reads those rows from D1 as they are by then, and saves them. A row that's gone from D1 is deleted.

Because a message only names a row, it can arrive late, twice or out of order and the copy still ends up right. **A new write to one of these tables has to call `copyToHistory` too**, or the copy goes out of date. `write-sites.test.ts` fails until someone has looked. Deleting an installation or a user has its own message, since D1's foreign keys change those rows without naming them.

When Postgres is down, jobs, routing and webhooks carry on, and the messages wait in the queue. They retry for about a day. A row Postgres refuses is split off from its batch, so only that row is held up.

The hourly cron does three things:

1. Drops the rows that D1's own cleanup drops.
2. Looks for installations, workspaces, users and machines that are gone from D1 but still have rows in Postgres, and queues their deletes again. A lost message can't leave a deleted person's data behind.
3. Compares an hour of each table in both databases, the one before the last whole hour, and copies a table's rows for that hour again when they differ.

It compares each hour once, so a change lost for an older row, or in an outage of more than a day, needs the backfill below to run again.

## Copying old rows

Rows from before copying began are copied by [`src/history/backfill.ts`](../apps/api/src/history/backfill.ts). It starts by itself on a database that hasn't had it:

1. The 15-minute cron puts one message that asks for old rows on the `history-copy` queue.
2. The consumer queues the keys of a table's next 1,000 rows like any other change, saves where it got to in Postgres (`history_backfill`), and sends the message again. Changes keep being copied in between.
3. Once every table is done, it compares the two databases six hours at a time, from 89 days ago to now. Hours that differ are copied and compared again, up to three times.
4. It logs `history.backfilled` with how many rows it queued. `rangesDiffering` is how many of those six-hour ranges never matched, and each has a `history.compared` warning.

If it stops, because of a deploy or because Postgres is down, the cron starts it again within half an hour from where it got to. To run it again from the start, `delete from history_backfill`.

## Log events

| Log event                 | What it says                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `history.copied`          | A batch was copied: `saved`, `deleted`, and `lagMs`, how long its oldest message waited     |
| `history.copy_failed`     | A batch will be tried again                                                                 |
| `history.copy_dropped`    | A message ran out of retries, with the rows it named                                        |
| `history.copy_not_queued` | A change couldn't be queued, with the rows it named                                         |
| `history.delete_repeated` | Deletes that never reached Postgres were queued again, with how many of each                |
| `history.backfill_failed` | A page of old rows failed, and the cron starts the backfill again                           |
| `history.backfilled`      | All old rows were copied and compared: `rows` and `rangesDiffering`                         |
| `history.compared`        | `same`, or the tables that `differ`, each with its row count, sum of ids and sum of changes |

## Queries

Run queries inside `withHistoryDb(env.HISTORY, async (db) => …)` from [`src/history/index.ts`](../apps/api/src/history/index.ts). It opens a connection and closes it after. `HISTORY` is optional, so check it's there first.

SQL that works in D1 can give a different answer in Postgres without failing:

- `max(0, null)` with several values is `null` in D1. Postgres writes it `greatest(0, null)`, which is `0`.
- `like` ignores case in D1. In Postgres that's `ilike`.
- `sum()` of whole numbers comes back as text, because Postgres makes it a `numeric`. Cast it: `sum(cost_micros)::bigint`.

## Tests

`createTestHistory()` in [`src/testing-history.ts`](../apps/api/src/testing-history.ts) starts [PGlite](https://pglite.dev), which is Postgres compiled to WebAssembly, with the migrations applied. There's nothing to install. Start one per test file.

To run the migrations on your own Postgres:

```sh
HISTORY_DATABASE_URL=postgres://localhost:5432/relayrunner pnpm --filter @relayrunner/api history:migrate
```

`wrangler dev` copies to that same database, `relayrunner` on `localhost:5432`. Without one, everything else works and the copies are retried.

## Production

Production uses the PlanetScale database's `main` branch. Merging a change to `apps/api/migrations-history` applies it there ([workflow](../.github/workflows/history-migrations.yml)). The Worker deploys at the same time, so its copies can fail until the new tables or columns are there. They're retried.

To set it up:

1. In Cloudflare, turn query caching off on the `relayrunner` Hyperdrive configuration. Its id is in `hyperdrive` in `apps/api/wrangler.jsonc`.
2. Save the `main` branch's direct connection URL (port 5432) as the `HISTORY_DATABASE_URL` secret on the GitHub repo.
3. Create the `relayrunner-history-copy` queue. A deploy fails without it.

To stop copying, remove the `HISTORY` and `HISTORY_COPY` bindings and the queue's consumer from `apps/api/wrangler.jsonc` and deploy. Nothing reads from Postgres yet, so the dashboard and routing don't change.

Deletes and the hourly cleanup stop too, so people and workspaces deleted from then on stay in Postgres. If copying stays off for more than a few days, empty the tables: `truncate workflow_job, job_timing, workflow_run, route_decision, route_decision_relay, activity_event, history_backfill`. The backfill then fills them again when copying is back on. If you didn't empty them, `delete from history_backfill` then, to copy what changed in between.

## Staging

Staging uses its own branch of the PlanetScale database. Branches share no data, so nothing on staging reaches the main branch. Each staging deploy applies the branch's migrations, and `staging:reset` drops the tables first. A reset only runs on the branch whose id is in `HISTORY_RESET_BRANCH` in the [Staging workflow](../.github/workflows/staging.yml), so a wrong URL can't wipe another one.

To set it up:

1. In PlanetScale, create a branch named `staging` in the same region as `main`, then create its default role.
2. In Cloudflare, create a Hyperdrive configuration named `relayrunner-staging` for that branch, with query caching off. Put its id in `env.staging.hyperdrive` in `apps/api/wrangler.jsonc`.
3. Save the role's direct connection URL (port 5432) as the `STAGING_HISTORY_DATABASE_URL` secret on the GitHub repo.
4. Put the branch's id, the part of the role's username after the dot, in `HISTORY_RESET_BRANCH` in the Staging workflow.
5. Create the `relayrunner-staging-history-copy` queue (`apps/api/scripts/staging-setup.sh` does).

Caching stays off because a report has to show the job that just finished, and Hyperdrive would repeat an earlier answer for up to a minute.

The check logs `history.checked`, with `connectMs` and `queryMs`. When it keeps failing, operators hear about it like any other failing cron.

# History database

Job history is moving from D1 to a Postgres database on PlanetScale, reached through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/). The plan and its steps are in [#1388](https://github.com/relayrunner/relayrunner/issues/1388). So far only staging is connected, and the only thing that uses it is a check every 15 minutes that it answers. D1 still holds everything.

## Tables

[`src/history/schema.ts`](../apps/api/src/history/schema.ts) has a copy of each D1 table that holds finished jobs, runs, routing decisions and activity, with the same names and columns. A test fails when the two differ, so change both together:

```sh
pnpm --filter @relayrunner/api db:generate --name <what_changed>       # D1
pnpm --filter @relayrunner/api history:generate --name <what_changed>  # Postgres
```

The daily summary tables aren't here yet. They're added when the reports that read them move.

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

## Staging

Staging uses its own branch of the PlanetScale database. Branches share no data, so nothing on staging reaches the main branch. Each staging deploy applies the branch's migrations, and `staging:reset` drops the tables first. A reset only runs on the branch whose id is in `HISTORY_RESET_BRANCH` in the [Staging workflow](../.github/workflows/staging.yml), so a wrong URL can't wipe another one.

To set it up:

1. In PlanetScale, create a branch named `staging` in the same region as `main`, then create its default role.
2. In Cloudflare, create a Hyperdrive configuration named `relayrunner-staging` for that branch, with query caching off. Put its id in `env.staging.hyperdrive` in `apps/api/wrangler.jsonc`.
3. Save the role's direct connection URL (port 5432) as the `STAGING_HISTORY_DATABASE_URL` secret on the GitHub repo.
4. Put the branch's id, the part of the role's username after the dot, in `HISTORY_RESET_BRANCH` in the Staging workflow.

Caching stays off because a report has to show the job that just finished, and Hyperdrive would repeat an earlier answer for up to a minute.

The check logs `history.checked`, with `connectMs` and `queryMs`. When it keeps failing, operators hear about it like any other failing cron.

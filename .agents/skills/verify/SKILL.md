---
name: verify
description: Check a change by running the part of RelayRunner it touches (dashboard, site, API, CLI) the way a person would use it, then show the output or screenshots. Use before calling a change done or opening a PR.
---

# Verify a change

`pnpm check` (lint, knip, format, typecheck and tests) has to pass first. This skill covers what the checks can't show: that the change works when someone uses it. Everything here runs from a fresh clone with no secrets.

## Dashboard (`apps/web`)

Start it against sample data, with no API and no sign-in:

```sh
pnpm install --frozen-lockfile
VITE_AUTH_DISABLED=true pnpm --dir apps/web dev --port 5179 --strictPort
```

Open the page you changed at `http://localhost:5179` with Playwright. Sample data lives in `apps/web/src/lib/sample/`, and some variants take a query param, such as `?sample=personal` or `?sample=low-balance`.

- Run `node scripts/layout-check.mjs <page>` on the changed page before you show anyone a screenshot. It fails when text runs over other text or out of its button at phone, tablet, laptop or desktop width, and saves a screenshot of each. Add `--click "<button>"` for a panel that a button opens. The dev server turns every flag on, so check the built demo too when a flag changes the page (`--origin <demo's address>/demo`).
- Open those screenshots, the 390px and 768px ones first. The script can't see a bad layout: a side column that drops under the page as a narrow strip, a large empty area, a card that stretches, or a name cut too short to tell rows apart.
- Look at the changed page in light and dark mode.
- Try the case that should fail or show nothing: empty data, a long name, a missing value.
- The same sample data is the [public demo](../../../docs/demo.md). After changing it, or adding a page or a `GET`, run `pnpm --filter @relayrunner/web build:demo && node scripts/demo-check.mjs`.
- Upload screenshots with the Uploads MCP or CLI and attach them to the PR. Never commit them.

## Site and docs (`apps/site`)

```sh
pnpm --dir apps/site dev --port 5178 --strictPort
```

Look at the changed pages, then run `pnpm --filter @relayrunner/site build:site && pnpm --filter @relayrunner/site seo-check`.

## API, webhooks and routing (`apps/api`, `apps/webhooks`)

The tests run the Workers against an in-memory D1. Add or extend a test that drives the changed route or webhook from the outside, including one request that should be refused, and run it with `pnpm vitest run <path>`.

When a query is new, or its SQL changes, check its plan on production before the merge: run `explain <the query>`, without `analyze`, in the `app` database on PlanetScale's `main` branch, which reads no rows. Write it the way Postgres does, with numbered parameters or values in place of each `?` (`docs/postgres.md`). A `Seq Scan` of a table that grows, such as `workflow_run` or `job_timing`, can slow the app down for everyone, and a local copy can pick another plan because production's statistics differ. Never run the query itself there to test it. No access to production? Say in the PR that the plan is unchecked.

When a change needs real webhooks, Durable Objects, containers or migrations, add the `deploy:staging` label to the PR (see `docs/staging.md`) and run a job through staging. To check the dashboard there, `node scripts/staging-browser.mjs /history --screenshot history.png` opens a page already signed in; it needs the `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` environment variables.

## CLI (`apps/cli`)

```sh
cd apps/cli
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
cargo run -- <the command you changed> --help
```

Run the changed command, once with an invalid input, and show what it prints.

## Report

In the PR or your reply, list what you ran, paste the relevant output, and link the screenshots. Say what you couldn't check and why.

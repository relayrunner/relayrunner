# Staging

Staging is a second copy of the dashboard, API and webhooks Workers at https://staging.relayrunner.dev, with its own D1 database, queues and GitHub App. Cloudflare Access lets only the RelayRunner team in, apart from the webhook and CLI paths. Use it to try a branch end to end (webhooks, routing, Durable Objects, containers, migrations) before it merges.

## Deploy a branch

- **From a PR:** add the `deploy:staging` label. The [Staging workflow](../.github/workflows/staging.yml) deploys the PR, and deploys it again on every push while the label stays. Staging runs one branch at a time, so the workflow removes the label from any other PR that had it and comments there.
- **Start over:** add the `staging:reset` label. The workflow wipes staging D1 and staging's [history database](history-database.md), rebuilds both from the branch's migrations, copies the operator tables from production, then deploys.
- **By hand:** Actions › Staging › Run workflow, with a branch and an optional reset.

Each deploy applies the branch's migrations to staging D1 first. A migration from a branch that never merges stays in staging D1 until the next reset.

Feature flags are all on in staging (`FLAGS_ALL_ON`), so flagged work shows up without changing anything in Flagship.

## Run jobs

Only the RelayRunner Staging GitHub App answers jobs in a staging repo. Push to [relayrunner/relayrunner-staging-ci-tests](https://github.com/relayrunner/relayrunner-staging-ci-tests), the repo it's installed on. Don't install the staging App on a repo that has the production App: both would answer the same `runs-on: relayrunner` jobs.

To connect a machine to staging:

```sh
RELAYRUNNER_URL=https://staging.relayrunner.dev npx relayrunner connect
```

## Data

Staging keeps its own data and copies only the settings operators keep on top of the code. [`src/db/table-kinds.ts`](../apps/api/src/db/table-kinds.ts) lists every table as `operator` (copied from production) or `own` (staging's own). Its test fails when a new table isn't listed.

- **Copied on reset:** `provider`, `price_finding` and `ai_setting`. Most provider setup lives in code (`packages/providers`), so staging already has it.
- **Never copied:** users, workspaces, installations, machines, jobs and everything else. Those rows belong to the production GitHub App, provider tokens are sealed with production's key, and customer data stays out of an environment that runs unreviewed branches.
- **Built on staging:** the job rollup (`job_rollup_hour`, `job_rollup_day`, `job_detail_day`, `job_report_day` and `job_rollup_state`) is built by staging's own hourly cron and installation tasks from staging's jobs. After `staging:reset`, each installation's rollup starts again at the next hourly cron and catches up to today in about an hour, one day per task about a minute apart. The Router's job estimates in `job_report_day` catch up more slowly, a day each hour. To try it on a branch, run jobs through `relayrunner/relayrunner-staging-ci-tests` and wait for the next hour's task.
- **Operators:** after each deploy, staging users whose GitHub account is an operator in production become operators. Sign in to staging once, then deploy again (or run the step below) to see Admin.
- **Routing summary:** `route_decision_hour`, the hourly counts of routing decisions, is built by staging's 15-minute cron from staging's decisions, a day's hours per run.

To run a step yourself (with `CLOUDFLARE_API_TOKEN` set):

```sh
pnpm --filter @relayrunner/api staging:sync --tables      # copy the operator tables again
pnpm --filter @relayrunner/api staging:sync --operators   # after a new operator signs in
pnpm --filter @relayrunner/api staging:sync --credits     # top up staging balances
```

## Sign in as an agent

Coding agents sign in without GitHub, with the same Access token they use for admin views ([cloudflare-access.md](cloudflare-access.md#agent-access)). With `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` set, open any page in a signed-in browser:

```sh
node scripts/staging-browser.mjs /usage --screenshot usage.png
```

It prints the API requests the page made and how long each took. To click around or measure more, import `openStaging` from that file in a Playwright script. Without a browser, keep the cookies in a file and send the Access headers on every request:

```sh
curl -X POST -c cookies.txt -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  https://staging.relayrunner.dev/api/staging/sign-in
```

Delete `cookies.txt` when you're done, and never commit it.

The session belongs to the **Staging agent** user, an admin of the `relayrunner` workspace. It has no GitHub account and isn't an operator, so the Admin pages, and anything that acts on GitHub as the signed-in person, need a person's sign-in. It loses the workspace after an hour, and signing in again brings it back. It works after a `staging:reset` too.

The route (`apps/api/src/routes/staging.ts`) answers only an Access service token, and only where `STAGING_AGENT_ORG` is set, which is `env.staging` in `apps/api/wrangler.jsonc`. Don't set it in production. A branch has to include this route for sign-in to work while staging runs it.

## What's left out

Staging has no Checks or Spend App, Boat OAuth, email, Workers AI, CI archive, PostHog or MCP servers. The `env.staging` blocks in each `wrangler.jsonc` say so. When a PR needs one of these, add its staging binding in that PR. Staging runs Stripe on the RelayRunner sandbox (see [stripe.md](stripe.md#where-each-mode-runs)), so top-ups, auto top-up and plan Checkout work there with test cards. Each deploy still tops up every staging workspace's balance to $25 when it's below $10 (`staging:sync --credits`, source `staging`), so mock jobs run without anyone adding a card. Holds keep jobs on the mock provider off a workspace that can't pay, so a workspace created since the last deploy needs another deploy, or that step run by hand, before its mock jobs run.

## Secrets

These are the only secrets staging needs.

| Secret                           | Where                                      | Made by                                                                                            |
| -------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `STAGING_GITHUB_APP_PRIVATE_KEY` | Secrets Store                              | The staging App's private key, converted to PKCS#8 (`openssl pkcs8 -topk8 -nocrypt -in <key>.pem`) |
| `STAGING_GITHUB_WEBHOOK_SECRET`  | Secrets Store                              | The webhook secret you type when creating the staging App                                          |
| `STAGING_PROVIDER_TOKEN_KEY`     | Secrets Store                              | Generated by `staging-setup.sh`                                                                    |
| `STAGING_STRIPE_SECRET_KEY`      | Secrets Store                              | A restricted key from the RelayRunner Stripe **sandbox** ([stripe.md](stripe.md))                  |
| `STAGING_STRIPE_WEBHOOK_SECRET`  | Secrets Store                              | The signing secret of the sandbox endpoint for `staging.relayrunner.dev/api/stripe/webhook`        |
| `STAGING_HISTORY_DATABASE_URL`   | GitHub repo secret                         | The direct URL of the staging branch of the [history database](history-database.md)                |
| `BETTER_AUTH_SECRET`             | Worker secret on `relayrunner-api-staging` | Generated by `staging-setup.sh`                                                                    |
| `GITHUB_APP_CLIENT_SECRET`       | Worker secret on `relayrunner-api-staging` | The staging App's client secret                                                                    |
| `CLOUDFLARE_API_TOKEN`           | GitHub repo secret (existing)              | The token D1 migrations already use, with the extra permissions below                              |

The workflow reuses the existing `CLOUDFLARE_API_TOKEN` repo secret. That token needs, on the RelayRunner account: Workers Scripts Edit, Workers KV Storage Edit (static assets), D1 Edit, Hyperdrive Edit, Queues Edit, Workers R2 Storage Edit, Containers Edit, Workflows Edit, Secrets Store Edit (binding a secret to a Worker needs Edit), and Account Settings Read. On the relayrunner.dev zone it needs Workers Routes Edit for the custom domain. When a `CLOUDFLARE_STAGING_API_TOKEN` secret is set, the workflow uses that token instead, except for the step that makes the Hyperdrive configuration. `CLOUDFLARE_ACCOUNT_ID` is already a repo secret. Staging's App IDs and Access AUDs are public, so they sit in `wrangler.jsonc`.

## One-time setup

1. Run `bash apps/api/scripts/staging-setup.sh` from the repo root, signed in with `wrangler login`. It creates the queues and R2 buckets, and generates `STAGING_PROVIDER_TOKEN_KEY` and `BETTER_AUTH_SECRET`. The staging D1 database (`relayrunner-staging`) already exists, and its id is in `apps/api/wrangler.jsonc`.
2. Create the **RelayRunner Staging** GitHub App on the relayrunner org: private, with the same permissions and events as the production App ([github-app.md](github-app.md)). Use these URLs:
   - Webhook URL: `https://staging.relayrunner.dev/api/webhooks/github`.
   - Callback URLs, in this order: `https://staging.relayrunner.dev/api/github/setup`, then `https://staging.relayrunner.dev/api/auth/callback/github`.
   - Request user authorization (OAuth) during installation: on. Redirect on update: on.
3. Store its private key and webhook secret in the Secrets Store under the names above, and set its client secret: `pnpm --filter @relayrunner/api exec wrangler secret put GITHUB_APP_CLIENT_SECRET --env staging`.
4. Put the App's ID, client ID and slug into `env.staging.vars` in `apps/api/wrangler.jsonc`.
5. Create the private repo `relayrunner/relayrunner-staging-ci-tests` and install only the staging App on it.
6. Put staging behind Cloudflare Access, so only the team can reach it (Access controls › Applications › Add an application › Self-hosted):
   - **relayrunner staging**, on the whole `staging.relayrunner.dev` host, with the reusable **RelayRunner team** and **RelayRunner agents** policies. Put its AUD into `ACCESS_AUD` in `env.staging` of `apps/api/wrangler.jsonc` and `apps/web/wrangler.jsonc`; the admin views accept it too. It's apart from production's Access apps, so a staging branch never holds a JWT production's admin API accepts.
   - **relayrunner staging bypass**, on `staging.relayrunner.dev` with the paths `api/webhooks`, `api/stripe/webhook`, `api/machines`, `api/auth/device` and `api/auth/oauth2`, with a Bypass policy for everyone. GitHub's webhooks and the CLI can't pass Access, and each of these paths checks its own signature or token.
7. Add the permissions above to the token behind `CLOUDFLARE_API_TOKEN`, then deploy `main` with a reset (Actions › Staging › Run workflow).

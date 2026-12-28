# Cloudflare Access

Cloudflare Access keeps dashboard preview URLs and the operator admin views private, while agents get in with a service token instead of a browser login.

## What is protected

| Hostname                                                            | Access          | Why                                                                                               |
| ------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------- |
| `<alias>-relayrunner-app.relayrun.workers.dev` (dashboard previews) | Yes, whole host | Previews run unreviewed code against production data.                                             |
| `<alias>-relayrunner-site.relayrun.workers.dev` (site previews)     | Yes, whole host | Previews run unreviewed code and receive the session cookie shared across `relayrun.workers.dev`. |
| `relayrunner-app.relayrun.workers.dev` (dashboard)                  | No              | The old dashboard host, which older CLIs still open. `app.relayrunner.dev` is the live one.       |
| `app.relayrunner.dev`, `app.relayrunner.app` (dashboard)            | Only `/admin`   | Same Worker as above. `/admin` and `/api/admin` sit behind the `relayrunner-app admin views` app. |
| `webhooks.relayrunner.app`                                          | No              | GitHub posts webhooks here and can't log in. The signature check protects it.                     |
| `api.relayrunner.dev`, `api.relayrunner.app`                        | No              | The dashboard reaches it over a service binding. `/api/admin/*` checks the Access JWT itself.     |

The API, webhooks, agents and demo Workers set `"workers_dev": false` and `"preview_urls": false`, so they have no hostnames under `relayrun.workers.dev`. Keep it that way: the session cookie is shared across `relayrun.workers.dev` (`SESSION_COOKIE_DOMAIN`), so every host there either runs reviewed production code or sits behind Access.

## Admin views

Paths under `/admin` and `/api/admin` on the dashboard Worker are for RelayRunner operators. Operators see an Admin section in the dashboard sidebar. Operators are users whose `role` column in the `user` table is `operator`, which Better Auth puts on `session.user.role`. A change shows up within five minutes, the session cookie cache's lifetime. Grant the first operator with SQL in the app's Postgres database ([postgres.md](postgres.md)): `begin isolation level serializable; update "user" set role = 'operator' where email = '...'; commit;`. Production ignores rows changed in D1, and the copy to D1 overwrites them. After that, operators grant and revoke each other on `/admin/users`. That list only decides who sees the links and who may use the D1 admin routes. Access decides who gets in. The old `/dev/*` paths redirect to `/admin/*`.

`packages/access` checks the `Cf-Access-Jwt-Assertion` JWT that Access adds to each request it lets through:

- If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is unset, the path returns 404.
- If the JWT is missing or invalid, the path returns 403 with a `reason`. This is what happens on the production `workers.dev` host, which has no Access app to add a JWT.
- If the JWT is valid, the request continues. `GET /admin/access` returns the caller's identity, either a person's email or a service token's Client ID.

The Worker checks the JWT in addition to the Access edge check. If the Access app is removed or misconfigured, these paths stay closed.

Operator pages outside `/admin`, such as another provider's console under `/provider`, still call `/api/admin`. Loading them doesn't pass through Access, so without a current Access cookie the call is redirected to Access's sign-in. The dashboard stops at that redirect (`lib/api.ts`) and sends the browser through `/admin/sign-in?to=<page>`, which Access guards, and back to the page. A provider's own workspace calls `/api/provider-account` and never meets Access.

To add an admin view, put its page under `/admin/` (`apps/web/src/routes/_authed/_workspace/admin.*.tsx`, plus a link in `adminNav`) and its data under `/api/admin/`. The API Worker's own `workers.dev` URL is public. `apps/api/src/app.ts` runs `requireAccess` (which calls `gateAdmin`) on all of `/api/admin/*`, so a new admin router there is gated without doing anything. It must not trust a header set by the dashboard Worker. Add `requireUser` and `requireOperator` to routes that touch D1 data.

## Users and workspaces

`/admin/users` lists everyone who has signed in, with a Role control (User or Operator). `/admin/workspaces` lists every workspace with its members, their workspace roles and its connected GitHub accounts. Their routes need an operator session as well as Access, so the agents' service token alone can't read or change them:

| Route                              | What it does                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/users`             | Every user, newest first, with `role` and how many workspaces they belong to.                                                                                           |
| `PATCH /api/admin/users/:id`       | Sets `{ "role": "operator" }` or `{ "role": null }`. Operators can't demote themselves. Logged.                                                                         |
| `GET /api/admin/workspaces`        | Every workspace, newest first, with its members and their roles, and its GitHub accounts.                                                                               |
| `DELETE /api/admin/workspaces/:id` | Deletes a workspace. Body `{ "uninstallGitHubApp": true }` also uninstalls the App from its GitHub accounts. Logged.                                                    |
| `DELETE /api/admin/users/:id`      | Deletes a user and the workspaces where they're the only member. Same body. `409` with the list when they share a workspace. Operators can't delete themselves. Logged. |

### Deleting test accounts

The two deletes exist to repeat new-user sign-up and onboarding tests. They aren't a user-facing feature. Both pages have a Delete button that asks you to type the workspace slug or the user's email.

A workspace delete disconnects its machines, wipes the Router and MachineLink Durable Objects that nothing would call again, takes RelayRunner's routing label off adopted GitHub runners, clears other members' active workspace, and deletes the row. Foreign keys remove its members, invites, machines, activity and route decisions. Without the uninstall box, its GitHub installations stay as unclaimed connections with their repos and job history, which a workspace can claim again. With it, the App is uninstalled on GitHub and those rows go too, so the next sign-up sees GitHub's first-install screen.

A user delete also removes their sessions, GitHub sign-in and device codes, so a CLI signed in as them (for example with `RELAYRUNNER_HOME=~/.relayrunner-test`) stops authenticating. GitHub still remembers that the user authorized the App. To see GitHub's consent screen again, revoke it under GitHub Settings, Applications, Authorized GitHub Apps.

## Runner prices

`/admin/prices` lists each provider rate's prices by the day they took effect, from our copy of each provider's prices (`providers/catalog/<id>/prices.json`, GitHub's included). Jobs are priced at the rate on the day they ran, so a price change is a new dated price in the copy, never an edit. Prices change only in a pull request to the copy. Operator session and Access, as above:

| Route                                | What it does                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `GET /api/admin/prices`              | Every rate, with today's price and its prices, oldest first, and what the check found.                 |
| `POST /api/admin/prices/:id/approve` | Puts a price file read the 2x guard held in force. Any other finding answers `PRICE_NOT_HELD`. Logged. |
| `POST /api/admin/prices/:id/dismiss` | Turns a found price down. The check won't raise the same price again. Logged.                          |
| `POST /api/admin/prices/check`       | Runs the price check now.                                                                              |

Once a day (06:30 UTC, its own cron in `wrangler.jsonc`) the API reads each provider's price page, listed with its parser in `packages/providers/src/price-sources.ts`, or the price file it publishes. A price a page or version 1 file shows that differs from ours is saved to D1 `price_finding` and raised once to operators. It prices nothing: to take it, change our copy in a pull request, or dismiss it. A version 2 file's prices are stored as read and price that provider's jobs, unless one moved more than 2x, which holds the read until an operator approves it here. The check tells operators when it finds a difference or when a page stops reading (a parser throws rather than guess when a page changes shape). A page that stops reading is reported once, with the URL it read, the error, when it last read and a link to that provider's Pricing page in the console. A hidden provider (a test cloud, or one still being set up) shows its error only in its console. Each page's last check and error are in D1 `price_check`.

## Webhook dead letters

`/admin/webhooks` is the first admin view. It lists GitHub webhook deliveries that failed every retry and reached `relayrunner-github-webhooks-dlq`, with Replay and Discard buttons and a bulk replay by event or repository. The API's DLQ consumer archives each one to the R2 bucket `relayrunner-webhook-dead-letters` as `YYYY/MM/DD/<delivery-id>.json`, and acks only after that write succeeds. A lifecycle rule deletes objects after 30 days. The archive is in R2, not D1, because D1 failing is the likeliest reason a delivery dead-letters.

Agents can call these routes on `app.relayrunner.dev` with the service token. The API accepts only the admin views app's JWT, so `/api/admin/*` answers 403 through a preview host, where unreviewed code runs:

| Route                                              | What it does                                                                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/webhooks/dead-letters`             | Newest first. `?cursor=` takes the `nextCursor` of the last page; `?event=` and `?repository=` filter.           |
| `POST /api/admin/webhooks/dead-letters/:id/replay` | Sends the original message, with its delivery ID, back to the main queue, then deletes the dead letter.          |
| `POST /api/admin/webhooks/dead-letters/replay`     | Bulk replay of up to 100 dead letters matching a JSON body of `{ "event", "repository" }`. A filter is required. |
| `DELETE /api/admin/webhooks/dead-letters/:id`      | Discards one.                                                                                                    |

Replaying acts on production. Fix the cause first, then replay what failed. An hourly cron logs `webhook dead letters rising` when `DEAD_LETTER_ALERT_THRESHOLD` (10) or more land in an hour, and tells operators.

## Operator notices

Everything the API tells operators goes to the ops Slack (`OPERATOR_SLACK_WEBHOOK_URL`, a Slack incoming webhook; feedback goes to `FEEDBACK_SLACK_WEBHOOK_URL` instead when that's set), the operator inbox (`OPERATOR_ALERT_EMAIL`, or `FEEDBACK_EMAIL` for feedback), or both. All of these are Worker secrets set with `cf workers secrets update`. Operators can also get their own email copy of each alert in Account settings. One table, `OPERATOR_ROUTES` in `apps/api/src/operator/notify.ts`, decides where each kind goes; change a kind's line there to move it.

| Kind                                                | Slack | Email |
| --------------------------------------------------- | ----- | ----- |
| Failing crons, tasks, unclaimed relays              | Yes   | Yes   |
| A workspace's broken integration or failing machine | Yes   | No    |
| Failing work that works again                       | Yes   | No    |
| Webhook dead letters rising                         | Yes   | Yes   |
| Price changes, unreadable pages                     | Yes   | Yes   |
| Feedback                                            | Yes   | Yes   |
| Signups, installs, firsts, uninstalls               | Yes   | No    |
| Runs that couldn't be routed                        | Yes   | No    |
| Usage limits, outsized workspaces                   | Yes   | No    |
| Workspaces whose routed jobs wait a long time       | Yes   | No    |
| Top-ups, grants, refunds, plan subscriptions        | Yes   | No    |
| Daily and weekly digests                            | Yes   | No    |

Problems that need an operator go to both. News goes to Slack only; emailing a news kind needs an email template for it first. Health alerts are split by who has to act (`operatorAudience` in `apps/api/src/operator/health-issues.ts`): only our own failing work is emailed, and when it works again that email gets a reply in the same conversation. The price check does the same when a price page reads again. Related emails share a made-up `References` id (`threadHeaders` in `packages/email/src/card.ts`) and the first email's subject after `Re: `, since Email Sending sets each Message-ID itself. A workspace's broken integration or machine already emailed its owners and admins, so operators see it in Slack and never hear that it cleared. Each line says what broke, for how long, and what it holds up.

Every notice names what it's about in words, never by internal id: the workspace's name, linked in Slack to its admin page (`/admin/workspaces/<id>`) with `workspaceLink` in `notify.ts`, and the runner, its owner or the GitHub account where there is one. Health alerts keep ids in their `health_issue` keys, so `apps/api/src/operator/alert-subjects.ts` reads the names behind each key before the alert goes out. A new key shape needs a line there, or its alert shows the raw key.

Every 15 minutes the API also posts operator pings to the ops Slack: new signups, App installs, a workspace's first machine, its first run routed to a machine, someone's first use of the Mac app (once per person, from `mac_app_first_use`), and runs that couldn't be routed (one ping per workspace per window). Workspaces an operator is a member of or installed, and operators' own signups, are left out (`apps/api/src/operator/operator-pings.ts`). Test accounts that aren't operators (like `ajwhitetest`) are left out by GitHub user id in `OPERATOR_PINGS_IGNORE_GITHUB_IDS` (wrangler.jsonc vars). App installs and uninstalls wait two minutes, then those made by the same person or in the same GitHub enterprise post as one message. An uninstall also says how many jobs were routed in the last 7 days and how long the slowest 5% waited (`apps/api/src/operator/install-pings.ts`). Once an hour the API also looks for workspaces whose routed jobs keep waiting: at least 20 of the jobs that finished in the last 24 hours, and at least 20% of them, waited over 15 minutes for a runner, whether they then started or were cancelled first. Each is pinged at most once a day (`apps/api/src/operator/waiting-workspaces.ts`). Feedback also posts here as it arrives, and can start a Claude Code routine that triages it (`FEEDBACK_ROUTINE_URL` and `FEEDBACK_ROUTINE_TOKEN`, see `apps/ops/README.md`).

## Account setup

All of this is already set up in the RelayRunner Zero Trust organization (team domain `relayrunner.cloudflareaccess.com`). Look in Zero Trust > Access to find each item.

- **Application** `relayrunner-app previews`: self-hosted, with the destinations `*-relayrunner-app.relayrun.workers.dev` and `*-relayrunner-site.relayrun.workers.dev` and 24-hour sessions. Its AUD tag is in `previews.vars.ACCESS_AUD` in `apps/web/wrangler.jsonc`.
- **Application** `relayrunner-app admin views`: self-hosted, with the destinations `app.relayrunner.dev/admin`, `app.relayrunner.dev/api/admin`, `app.relayrunner.app/admin` and `app.relayrunner.app/api/admin`, 24-hour sessions, and the same login methods and policies. Its AUD is the second entry of `vars.ACCESS_AUD` in `apps/web/wrangler.jsonc`, and the only entry in `apps/api/wrangler.jsonc`.
- **Login methods**: GitHub (the `RelayRunner Cloudflare` OAuth app in the relayrunner org), Cloudflare login (limited to members of the RelayRunner account), and One-time PIN.
- **Policy** `RelayRunner team` (Allow): members of the `relayrunner` GitHub org, plus the team's email addresses as a fallback. Adding someone to the GitHub org gives them access.
- **Policy** `RelayRunner agents` (Service Auth): the `relayrunner-agents` service token. The token expires after one year.

To rebuild the setup, create the application with the same domain and attach both policies, then copy the new AUD into `wrangler.jsonc`. Copy the admin views AUD (never the previews one) into `vars.ACCESS_AUD` in `apps/api/wrangler.jsonc`, which checks the JWT on `/api/admin/*`. Deploy `api`, `webhooks` and `web` so that the `preview_urls` settings apply.

## Agent access

Store the token where agents read their environment, and never in the repository:

```sh
CF_ACCESS_CLIENT_ID=...
CF_ACCESS_CLIENT_SECRET=...
```

Send both headers with every request:

```sh
curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
     https://app.relayrunner.dev/admin/access
```

Access sets no cookie for a service token, so a browser has to send the headers on every request too. In Playwright, add them with `context.route` for that one origin, as `scripts/staging-browser.mjs` does. `extraHTTPHeaders` would send the token to every other site the page loads from.

The token gets you past Access, and the dashboard's own sign-in comes after it. On staging, agents can sign in there as well ([staging.md](staging.md#sign-in-as-an-agent)). In production they can't.

To rotate the token, create a new one, add it to the Service Auth policy, update the agents, and then revoke the old token.

## Custom domains

The dashboard serves `app.relayrunner.dev`. It also keeps `app.relayrunner.app`, where CLIs and Mac apps connected before the move still call `/api/*`; a Redirect Rule on the relayrunner.app zone sends every other path there to `app.relayrunner.dev`. `relayrunner-app admin views` covers both hosts. For each new host, add a destination to that app, or add a self-hosted Access application for the paths `<host>/admin` and `<host>/api/admin`, with the same two policies. Add any new AUD to the top-level `vars.ACCESS_AUD` in both `apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`, separated by a comma from the AUDs already there. Admin views then work in production for allowed people and agents.

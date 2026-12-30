# RelayRunner ops

The operator MCP server at `https://agents.relayrunner.dev/ops` (the old `agents.relayrunner.app` host works too). RelayRunner operators connect an agent to it to check production: health, workspaces, users, routing and single-job traces.

```
agent ──▶ relayrunner-ops ──▶ relayrunner-api /api/ops (service binding)
          /ops zone routes     checks the token and the operator role
   │
   └─ OAuth sign-in ──▶ app.relayrunner.dev (Better Auth in relayrunner-api)
```

## Hosting

The Worker has no custom domain. On each of the public MCP server's hosts (`agents.relayrunner.dev`, and the old `agents.relayrunner.app`), it owns two zone routes: `/ops*` and `/.well-known/oauth-protected-resource/ops*`. Cloudflare runs a route ahead of a custom domain on the same hostname, so these paths reach `relayrunner-ops` and everything else still reaches `relayrunner-agents`, which never holds operator code. The routes also match paths like `/opsfoo`; the Worker answers 404 for those.

## Signing in

Operators sign in the same way as for the public server: add the URL, and the client finds the dashboard's auth server at `/.well-known/oauth-protected-resource/ops`. The token is for this server's own resource (`OPS_MCP_URL` in `apps/api/wrangler.jsonc`):

1. Only an operator (`user.role = 'operator'`) gets a token for it (`agentGrantClaim` in `apps/api/src/auth/agent-auth.ts`). The sign-in still asks which workspaces to share, but an ops token reads across all of them.
2. Each call forwards the token to the API's `/api/ops` routes, which verify it for that resource and read the role from D1 again (`apps/api/src/middleware/ops.ts`). Revoking operator on `/admin/users` cuts off the next call.
3. Tokens for the public server don't open `/api/ops`, and ops tokens don't open any other route.

Each operator gets 60 calls a minute.

## Tools

| Tool             | What it reads                                                                        |
| ---------------- | ------------------------------------------------------------------------------------ |
| `ops_status`     | What's wrong now and whose it is, stuck jobs, dead letters and routing over 24 hours |
| `list_problems`  | Every open problem, older ones too, by code or workspace                             |
| `stuck_jobs`     | Relay jobs no runner has claimed, and routed jobs waiting over 30 minutes            |
| `find_workspace` | Workspaces by id, slug, name or GitHub login, with members, machines and recent jobs |
| `find_user`      | Users by id, email or name, with role, workspaces and GitHub login                   |
| `install_health` | Broken workspace integrations: suspended Apps, rejected tokens, paused exports       |
| `routing_health` | Routing across workspaces over 24 hours or 7 days (Admin › Routing)                  |
| `job_trace`      | One routed run by job or run id: jobs, route decisions, machines and retries         |
| `digest`         | The operator digest for any day or week, without posting it to Slack                 |
| `dead_letters`   | Webhooks that failed every retry, kept 14 days                                       |
| `list_feedback`  | Feedback from the dashboard, agents, Mac crash reports and emails, with our status   |
| `list_flags`     | Feature flags in Flagship: on or off for everyone, and who each rule turns it on for |
| `audit_log`      | The changes made with the tools below, how each ended and what it replaced           |

### Problem codes

`ops_status`, `list_problems` and `find_workspace` answer open health issues as problems. Each has a `code` that stays the same while its message is reworded, a `level` (`warn` or `bad`), an `owner` (`us` or `customer`) and what to do `next`. The codes are defined once, in `apps/api/src/operator/problems.ts`. A new kind of health issue answers `UNKNOWN_PROBLEM` until it gets a code there. Repeats of a customer's problem in one workspace are one problem with a `count`.

Problems that can stay open for weeks with nothing new, such as a runner someone removed, are current for a day. After that `ops_status` only counts them, under `older`.

### Changes

Each change takes two calls. The first only previews: it says what would change and returns a confirmation token. The second, with the same arguments and that token, applies it. The token is an HMAC of the operator, the tool and its exact arguments, and lasts 5 to 10 minutes, so an agent can only apply what the person saw. Each confirmed change is saved in the `ops_audit` table before it's applied, with what it replaces, then marked `applied`, or `failed` when it was refused and changed nothing. If the record can't be saved, nothing changes. One that stays `started` was cut off or hit an error partway, so it may have been applied (`apps/api/src/operator/ops-actions.ts`).

| Tool                    | What it changes                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `replay_dead_letter`    | Sends a webhook dead letter back through the webhook queue                                                          |
| `discard_dead_letter`   | Deletes a webhook dead letter                                                                                       |
| `rerun_install_task`    | Queues an installation's signals refresh, the rest of an uninstall's deletes, or a provider connection's usage sync |
| `set_operator`          | Grants or revokes a user's operator role (never your own)                                                           |
| `pause_routing`         | Pauses a workspace's routing: its jobs run on their GitHub-hosted label until resumed                               |
| `set_usage_limits`      | Sets a workspace's relay limits and monthly job cap                                                                 |
| `set_plan`              | Sets a workspace's plan                                                                                             |
| `grant_credit`          | Adds credit to a workspace's balance                                                                                |
| `check_price_file`      | Runs the price check for one provider now                                                                           |
| `set_feedback_status`   | Marks feedback open, addressed or won't fix, for our records (the sender isn't told)                                |
| `email_feedback_sender` | Emails the person who sent a piece of feedback, with replies going to the feedback inbox                            |
| `set_flag`              | Turns a feature flag on or off for a workspace, a user, the operators or everyone                                   |
| `reseal_secrets`        | Seals stored secrets again with the newest key, after a key rotation                                                |

`email_feedback_sender` is the only tool that writes to someone outside the team. The operator writes the message, and the email goes out from `EMAIL_FROM` on the sending domain with `FEEDBACK_EMAIL` as its reply-to (or a `reply_to` address the operator names, such as their own), quoting the summary of the feedback it answers (`apps/api/src/operator/feedback-reply.ts`). Anonymous crash reports have no address, and the audit log keeps every email sent, so the same email can't go out twice.

The read tools read the database and R2 in `apps/api/src/operator/ops-lookups.ts` and the modules it names, sharing code with the Admin pages and the digest. None calls GitHub or the Router. `stuck_jobs` and `ops_status` also ask each stuck relay's pick runner (its Durable Object) what it's doing. The flag tools call Cloudflare Flagship's REST API with the `FLAGSHIP_API_TOKEN` secret ([docs/feature-flags.md](../../docs/feature-flags.md)).

## New feedback

The server supports the MCP [Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`) with one event type, `feedback.received`, by poll (`events/poll`), push (`events/stream`) or webhook (`events/subscribe`). Clients that support Events can subscribe to it and hear about new feedback without an agent calling `list_feedback`. The optional `source` argument limits it to `dashboard`, `agent`, `machine` or `email` feedback. Each event carries the feedback's id, source, category, summary and workspace, and `list_feedback` has the rest. Operators' and test accounts' feedback is left out. A push stream checks for new feedback every 30 seconds and closes after 10 minutes, so the client reconnects with its cursor and a fresh token. The cursors come from `GET /api/ops/feedback/events` (`apps/api/src/operator/feedback-events.ts`), and the handlers are in `src/events.ts`.

For a webhook, the client gives an https URL and its own `whsec_` secret. Before the first delivery to a URL, the API POSTs a signed `verification` envelope, and the endpoint must echo its `challenge` in a 2xx answer. After that, each new piece of feedback is POSTed with Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) and `X-MCP-Subscription-Id`, in order, through the operator-pings queue. A subscription lasts an hour unless the client asks for between 5 minutes and a day, and the client subscribes again to refresh it. A failing endpoint is retried for about 15 minutes, then delivery pauses until the next refresh, which replays from the client's cursor. An operator can hold 20 subscriptions, and one who loses the role gets a `terminated` envelope. The URL must be a public host name, not an IP address, and redirects aren't followed. Secrets are sealed with `PROVIDER_TOKEN_KEY` and aren't in the reseal list, since a subscription lives a day at most. Deliveries are signed with one secret at a time, so a client rotating its secret should accept the old one for a few minutes. The code is in `apps/api/src/operator/event-webhooks.ts`.

Claude clients don't support Events yet, so an agent there hears about new feedback through a Claude Code routine instead. Each new piece of feedback from someone who isn't an operator or a test account starts a run of the routine. The operator-pings queue posts the feedback's id, source, category, workspace and words to the routine's API trigger, keyed per feedback so a retry can't start a second run (`apps/api/src/operator/feedback-routine.ts`). The sender's email stays out of the run, so the session reads it with `list_feedback` if it needs it.

To turn it on:

1. At claude.ai/code/routines, create a routine with this repo and the ops MCP connector. Give it a prompt such as: "A new piece of RelayRunner feedback is below. Read it with list_feedback, look into it with job_trace and the code, and post what you found and what you'd change. Don't contact the sender, and don't call set_feedback_status without a person's OK."
2. Under **Select a trigger**, add an **API** trigger and click **Generate token**. The token is shown once.
3. Set both values as secrets on `relayrunner-api`: `FEEDBACK_ROUTINE_URL` (the fire URL the trigger shows) and `FEEDBACK_ROUTINE_TOKEN`. Use `cf workers secrets update`.

With either secret unset, nothing is sent. A routine takes up to 30 runs an hour, so a burst past that retries with backoff. To change the routine's prompt, edit it on claude.ai. Generating a new token revokes the old one, so update the secret after you do.

## Feedback by email

An email to the feedback inbox (`FEEDBACK_EMAIL`, a Google Group) is saved as feedback with the source `email`, so it posts to Slack, takes a status and shows in `list_feedback` like the rest (`apps/api/src/operator/email-feedback.ts`). Three kinds of email are skipped: the app's own, which are already saved, operators', and automatic replies. At most 10 emails an hour are saved from one address, and 60 from everyone. The group keeps every email either way.

An email can claim to be from anyone, so its sender is stored as written and never matched to a user. `email_feedback_sender` writes to that address.

The setup is done once, after a deploy that has the `email` handler:

1. In Cloudflare, under Email Routing on relayrunner.app, add a custom address such as `feedback-intake@relayrunner.app` that sends to the `relayrunner-api` Worker. Don't use `feedback@relayrunner.app`, which forwards to the group.
2. In Google Groups, add that address as a member of the feedback group, with every email delivered.

## Feedback in Slack

New feedback posts to #relayrunner-feedback as the RelayRunner Ops Slack app's bot, and the emoji on each message stay in step with `set_feedback_status` (`apps/api/src/operator/slack-feedback.ts`):

- When an operator adds ✅ to a feedback message, the feedback is marked addressed under that operator. When they add 🚫, it's marked won't fix. An operator is a Slack account whose email matches a RelayRunner operator's.
- When one comes off, what's left decides: addressed while any ✅ remains (the bot's included), otherwise won't fix while any 🚫 remains, otherwise open.
- `set_feedback_status` puts the bot's ✅ (addressed) or 🚫 (won't fix) on the message and takes the other one off. Opening it again takes both off.

To set it up:

1. In the RelayRunner Ops app at api.slack.com/apps, add the bot scopes `chat:write`, `reactions:read`, `reactions:write`, `users:read` and `users:read.email`, then reinstall it.
2. Set `SLACK_BOT_TOKEN` (the Bot User OAuth Token) and `SLACK_SIGNING_SECRET` (Basic Information) as secrets on `relayrunner-api`. `FEEDBACK_SLACK_CHANNEL` in `apps/api/wrangler.jsonc` names the channel.
3. Invite the bot to the channel: `/invite @RelayRunner Ops`.
4. Under Event Subscriptions, turn events on with the Request URL `https://app.relayrunner.dev/api/slack/events`, and subscribe to the bot events `reaction_added` and `reaction_removed`.

Without the token, feedback goes through `FEEDBACK_SLACK_WEBHOOK_URL` as before, and nothing syncs. Feedback posted before the bot took over has no saved message, so a ✅ on it does nothing.

## Setup

Add a Workers Builds trigger for `relayrunner-ops`, like the other Workers. Deploy the API first, so the auth server knows the ops resource.

# Observability

All four Workers send logs and traces to Workers Observability in the Cloudflare dashboard (`observability` in each `wrangler.jsonc`). Each Worker can also export the same logs and traces over OpenTelemetry (OTLP) to an outside backend.

## What gets traced

Cloudflare traces every invocation on its own: fetch handlers, queue batches, cron runs, Durable Object calls and alarms, D1 queries, R2 and KV calls, and outbound `fetch`. On top of that, the code adds a few spans of its own (`apps/api/src/tracing.ts`):

| Span                  | Where                                        | Tagged with                                                                |
| --------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| `webhook.process`     | Webhook batch request, one per delivery      | `github.event`, `github.action`, `github.delivery_id`, repo, job, run, lag |
| `webhook.dead_letter` | API DLQ consumer, one per dead letter        | Same as above                                                              |
| `router.route`        | `Router.route`, one per routing decision     | Workspace, repo, run, the runner and step chosen, or the reason for none   |
| `pick.run`            | `PickRunner` alarm, one per pick runner      | Job, repo, attempt, result (`routed`, `no_runner`, `error`...), runner     |
| `machine.run`         | `MachineLink.run`, one per job sent to a Mac | Machine, route, job, result (`sent`, `offline`...)                         |

API requests are named after the route they matched, such as `GET /api/machines/:id`. The webhook ingress tags its request with `github.delivery_id`. Queue sends and consumes land in separate traces, so search for that id to follow one delivery from ingress to the consumer.

### Who made the call

Requests and spans carry ids, never emails, names or logins, so you can find everything one user, workspace or machine did:

| Attribute                    | Set on                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `user.id`                    | API requests from a dashboard session, an agent token or a machine token (the owner), MCP calls |
| `relayrunner.workspace_id`   | API requests for a workspace, `router.route`, `machine.run`                                     |
| `relayrunner.agent_grant_id` | API requests and MCP calls made with an agent token                                             |
| `relayrunner.machine_id`     | Machine-token API requests, the machine's WebSocket messages, `machine.run`                     |
| `github.installation_id`     | `webhook.process`, `router.route`, `pick.run`                                                   |

These land on the request's root span (or on the custom span that ran), and Workers Issues shows them with each occurrence. To filter, open **Workers & Pages** > **Observability**, pick **Traces** or the Query Builder, and add a filter such as `user.id = <id>`. A log line belongs to its invocation's trace, so open the trace from the log to see these ids.

To add a span, wrap the work in `traced(name, attributes, fn)`. Use `annotate(attributes)` to tag whichever span is active. In tests, `cloudflare:workers` resolves to `tests/cloudflare-workers.ts`, whose tracing does nothing.

## Logs

The API logs through `@relayrunner/log` (`apps/api/src/log.ts`), never `console.*` directly (oxlint's `no-console` rule enforces it outside tests and scripts). Each line is one JSON object:

```json
{
  "level": "info",
  "event": "routing.decision",
  "msg": "job routed",
  "service": "api",
  "env": "production",
  "version": "4f1c…",
  "requestId": "8f3c…-IAD",
  "workspaceId": "ws_…",
  "repo": "acme/app",
  "runId": 654,
  "result": "routed",
  "step": "github",
  "runnerKind": "github",
  "decideMs": 38
}
```

- `event` is the stable name dashboards and alerts filter on. It never changes once it ships. `msg` is for people and can change at any time. Every event is listed in `API_EVENTS` (`apps/api/src/log.ts`), so a typo fails the typecheck.
- `level` is `debug`, `info`, `warn` or `error`, and each goes to its own `console` method, so the Workers Observability level filter works. `LOG_LEVEL` drops lines below it (default `info`).
- `error` means a person should look. Workers Issues alerts on error lines, so work that tries again logs a failure as `warn` and keeps `error` for when it gives up: a pick runner that rearms or gives way logs `warn`, and one that gives up logs `error`. `isTransient` (`apps/api/src/transient.ts`) names the failures a retry usually fixes: GitHub 5xx, timeouts, dropped connections, D1 overloaded. Use `isTransientOverRpc` for an error a Durable Object call threw, since it loses its class on the way.
- Error messages stay the same for every customer, so Issues groups them into one issue. A failed GitHub call reads `POST /repos/:owner/:repo/actions/runners/generate-jitconfig failed with 500` (`pathPattern` in `apps/api/src/github/github-api.ts`), and the line carries the repo or installation as fields.
- Ids use one set of names: `workspaceId`, `installationId`, `userId`, `machineId`, `repo` (owner/name), `jobId`, `runId`, `routeId`, `deliveryId`, `provider`. Log user ids, never emails, names or logins.
- Durations are milliseconds and end in `Ms` (`waitMs`, `lagMs`). Fields a chart groups by take a short, fixed set of snake_case values.
- An `error` field takes anything thrown and is logged as `{ name, message, stack, cause }`. Only `error` lines keep the stack. Workers Issues alerts on any line with a stack trace, so use `warn` for a failure the code handles (a retry or a fallback) and `error` for one someone should look at.

Each entry point sets the ids its lines share with `withLogContext`: a request (its Ray ID as `requestId`), a webhook delivery (its delivery id), a routing decision. `annotate` adds the ids it puts on the span (user, workspace, machine) to the log context too. Run `pnpm dev` with `LOG_FORMAT=pretty` (in `.dev.vars.example`) to read lines in the terminal.

### Wide events

A wide event is one line per unit of work, written when its outcome is known, with every field a chart groups or filters by. Dashboards count these. Other lines are warnings, errors and detail for debugging.

| Event                   | Written when                                                                                        | Group by                                                                                                                              | Measures                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `routing.decision`      | The Router decides where a run's job goes (`Router.route`, and `Router.reroute` with `rerun: true`) | `result` (`routed`, `waiting`, `no_runner`), `step`, `runnerKind`, `reason`                                                           | `decideMs`                                                                            |
| `pick.finished`         | A pick runner ends (`PickRunner` alarm)                                                             | `result` (`routed`, `no_runner`, `not_needed`, `error`...), `stage` on errors, `runner`, `next` (`retry`, `rearm`, `done`, `give_up`) | `durationMs`, `queuedForMs`                                                           |
| `webhook.processed`     | The queue consumer finishes or retries a GitHub delivery                                            | `app`, `githubEvent`, `action`, `status` (`processed`, `retrying`), `handler`, `result`                                               | `lagMs`, `durationMs`, `attempts`                                                     |
| `machine.dispatch`      | A job is handed to a machine, from its webhook or the waiting line                                  | `source`, `result` (`sent`, `offline`, `wrong_place`, `error`)                                                                        | `sendMs`, `waitMs`                                                                    |
| `sweep.relays_waiting`  | Every 15-minute sweep, even with none waiting                                                       |                                                                                                                                       | `waiting`, `rescued`, `active`, `blocked`, `settled`, `installations`, `oldestWaitMs` |
| `sweep.unfinished_jobs` | Every 15-minute sweep, after asking GitHub about jobs left open over an hour                        |                                                                                                                                       | `checked`, `settled`, `stillOpen`, `gone`, `failed`                                   |

Never sample wide events, so their counts stay exact. In Grafana, count them with LogQL, for example routing decisions by hour:

```logql
sum by (result) (count_over_time({service_name="relayrunner-api"} | json | event="routing.decision" [1h]))
```

### Relay claims

A relay job is claimed when a pick runner (`apps/api/src/durable-objects/pick-runner.ts`) registers a JIT runner, opens a session, and GitHub hands it the job. When any step fails, `pick.finished` has `result: "error"` and `stage`, the step it was on: `token`, `status`, `register`, `runner_version`, `session`, `wait`, `claim` or `answer`. Before a claim, `queuedForMs` measures the age of the job that started the runner (`jobId`). After a claim it measures the time from GitHub creating the claimed job (`claimedJobId`) until the runner claimed it. GitHub can hand the runner a different job. If the runner can't identify that job or read its creation time, it omits the wait. A transient failure (`transient: true`) retries with backoff (`next: "retry"`) without using up an attempt. Once a job is claimed the runner can't start over, so D1 reads (`d1.read_retried`, also logged for a write that [Postgres didn't keep](postgres.md#when-postgres-goes-away)) and the call to the Router (`object.call_retried`, then `router.asked_again` if an earlier try had reached it) are retried inside it for up to 8 minutes. If the pick or check itself fails, `pick.errored` (an `error` line) has the cause, the job is ended as failed, and `pick.finished` has `result: "no_runner"` with `errored: true` (or `check_failed`). The answer is retried until 9 minutes after the claim (`runner.completion_retried`). An `error` line with `unanswered: true` means GitHub hadn't confirmed it by then, so the relay usually fails without its runner. If GitHub turns out to have it, `pick.handed_off` follows with `result: "done"`.

Once a relay is answered, its decision is recorded and the hosted jobs it sent are watched. `pick.handoff_retrying` says part of that failed and is tried again for up to a day, and `pick.handed_off` says it's done, with how many jobs had queued before their decision (`watched`). `pick.not_recorded` (an `error` line) says it was given up on, so a job stuck on a provider may not have moved.

The 15-minute sweep logs `sweep.relays_waiting`: relays queued over 5 minutes that are still being tried (`active`) or that it started again (`rescued`), and the ones that don't count as waiting: relays whose org's runner group leaves the repo out (`blocked`), and relays a rescue found already started or gone on GitHub while our row still says queued because their later webhooks never arrived (`settled`). Two sweeps in a row with any waiting raise the `relays:unclaimed` health issue, which posts to the operator Slack webhook and email. The alert says GitHub may not be handing out jobs and links its status page, since that was the cause on 2026-12-30. When it clears, both hear. The operator tool `stuck_jobs` lists the same relays, with how many runners each has had.

Every minute, `checkWebhookQueue` (`apps/api/src/ingest/webhook-queue-check.ts`) logs `webhook.queue_stalled` and fails when over 200 webhooks wait and the oldest is over 2 minutes old. Look for batches that failed or ran for minutes: Cloudflare runs fewer batches at a time while they fail, and a hung one can hold the last slot. Once the cause is gone, pausing and resuming the queue's delivery starts it at once, and no webhook is lost. A delivery that takes over a minute is stopped and retried (`PROCESS_LIMIT_MS` in `webhook-queue.ts`), so it can't hold its batch.

The consumer sends each batch to the API Worker's own `fetch`, which runs near the database (`apps/api/src/ingest/webhook-handoff.ts`), so a delivery's lines belong to a `POST /api/internal/webhook-batch` request. `webhook.handoff_failed` says that didn't work: the consumer processed the batch itself, or retried it when no answer came within two minutes. A few during a deploy are normal, because the two sides can be different versions.

The same sweep logs `sweep.unfinished_jobs`. GitHub sometimes never delivers a job's `in_progress` or `completed` webhook, which leaves the job looking queued or running on the Runners page and keeps its spend out of the totals. Each job left open over an hour is checked against GitHub at most once an hour and saved as its webhook would have saved it (`apps/api/src/ingest/unfinished-jobs.ts`). A steady `settled` count means webhooks are going missing.

When an org uninstalls the App, its workspace stays but is inactive (`github_installation.uninstalled_at`), its queued installation tasks are dropped without counting as failures, its tasks' health issues are deleted, and its connected machines stop asking GitHub about jobs already sent to them. An org that reinstalls gets its checks back. It keeps its first installation id in RelayRunner, and `installation_github_id` has the ones GitHub gave it since. Log lines have the first one too, except for a webhook's own context and dead letters, which show what GitHub sent. `github.installation_id_unread` says that id couldn't be read when a token was needed, so the last one known was used. When a workspace is deleted, it goes at once, and what's left of its jobs and runs after 20 seconds is deleted by `forget-installation` tasks, each queuing the next. `installation.delete_failed` says the first try hit an error and a task took over. If a task uses up its tries, the `lost:forget-installation:<id>` health issue opens, and that org's data is still there: queue the task again with the operator tool `rerun_install_task`. `machine.sent_job_not_checked` also stops a day after the job was sent, since GitHub no longer has it queued.

```logql
# Claim failures by stage, per 10 minutes
sum by (stage) (count_over_time({service_name="relayrunner-api"} |= "pick.finished" | json | result="error" [10m]))
# Time to claim, p95
quantile_over_time(0.95, {service_name="relayrunner-api"} |= "pick.finished" | json | result=~"routed|no_runner|check_passed|check_failed" | queuedForMs != "" | unwrap queuedForMs [15m])
```

### D1 overloads

D1 runs one query at a time, so one long query holds up the rest, and past a few seconds D1 turns them away with "D1 DB is overloaded". It also turns every query away for a few seconds once the database uses too much in 10 seconds ("Too many resources consumed within a 10 second window"). Heavy reads on a replica seem to count toward that too: on 2026-12-24 they were followed by refusals on a primary that was nearly idle, and later that day by refusals of report reads alone. Reads made with SELECT are retried (`d1.read_retried`), and queued work is tried again. Operators get one Slack message an hour at most (`d1_overload` in `apps/api/src/operator/ping-queue.ts`).

`d1.slow_query` (`apps/api/src/db/watch.ts`) is written for every query that took a second or more, and for every one turned away. Only 5% of traces are kept, so use these lines to find the cause:

| Field        | Meaning                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `work`       | What ran it: `GET /api/usage`, `webhook:workflow_job`, `task:signals`, `cron:sweepPicks`, or a span's name such as `pick.run`. Without one, the invocation's entrypoint names the Durable Object |
| `result`     | `ok`, `overloaded` or `failed`                                                                                                                                                                   |
| `reason`     | D1's message when it turned the query away or failed it: queued for too long, or too many resources                                                                                              |
| `startedAt`  | When it was sent                                                                                                                                                                                 |
| `durationMs` | How long it took, counting its wait behind other queries                                                                                                                                         |
| `session`    | `true` when it went through a D1 session, so a read replica may have run it. The primary often does instead, so don't rule these out. `servedByPrimary` says which, when D1's answer did         |
| `query`      | The SQL, without its values. `table` is the first table it names, and `statements` counts a batch's                                                                                              |

1. List the lines from 30 seconds before the first `overloaded` one to the end of the burst, sorted by `startedAt`.
2. The cause is usually the earliest line with a long `durationMs`, sent before the others started to wait. The lines that start after it and end with it were waiting. When `reason` says too many resources and no slow line comes first, look for many reports in the 10 seconds before: list the `/api/` requests that ended then. An agent's come from `https://relayrunner-api/`.
3. The `overloaded` lines show what was affected, by `work`. `http.request_failed`, `webhook.dead_lettered`, `installation_task.dropped` and `pick.errored` in the same minutes show work that didn't recover.

```logql
{service_name="relayrunner-api"} |= "d1.slow_query" | json | line_format "{{.startedAt}} {{.durationMs}}ms {{.result}} {{.work}} {{.query}}"
```

If no line starts before the burst, the cause didn't go through `createDb`: look at migrations, and at queries someone ran by hand.

### Installation tokens

GitHub lets the App mint 2,000 installation tokens an hour across every installation, and blocks new tokens for a while past that. A token lasts an hour and is reused until 5 minutes before it expires. Picks, takeovers and machine jobs get it from their workspace's Router (`apps/api/src/github/workspace-token.ts`), which holds it in memory, so mints run about one per active installation per hour rather than one per job. Each mint logs `github.installation_token_minted`. A mint GitHub refuses for its limit logs `github.installation_token_limited` and holds back every mint in that isolate until GitHub's `retry-after` (else a minute), using the last token while it has a minute left.

```logql
# Installation tokens minted per hour (the App's limit is 2,000)
sum(count_over_time({service_name="relayrunner-api"} |= "github.installation_token_minted" [1h]))
```

Only `service_name` (and the level) are stream labels. Ids stay in the line, so filter on them after `| json` rather than grouping by them.

## Sampling

Cloudflare bills Workers Logs and Traces by the GB ingested and stored, past an allowance each month. Sampling is head-based: a sampled-out invocation is dropped whole, errors included. So logs stay at 100%, and traces carry the savings.

| Worker                 | Logs                     | Traces |
| ---------------------- | ------------------------ | ------ |
| `relayrunner-api`      | 100%                     | 5%     |
| `relayrunner-webhooks` | 100%, no invocation logs | 1%     |
| Others                 | 100%                     | 100%   |

To follow one delivery or request without a trace, search the logs for its `deliveryId` or `requestId`. To check volume per Worker, call `GET /accounts/<account>/workers/observability/usage?from=<ms>&to=<ms>`, or open **Billable Usage** in the dashboard.

## Grafana Cloud

The API exports its logs and traces to RelayRunner's Grafana Cloud stack over OTLP, alongside Workers Observability, which keeps its own copy (`persist: true`). Logs land in Loki, and traces in Tempo.

### Export

1. In the Cloudflare dashboard, go to **Observability** > **Destinations** and add `grafana-logs` and `grafana-traces`, with the stack's OTLP endpoints (`<otlp gateway>/v1/logs` and `/v1/traces`) and an `Authorization: Basic <base64 of instanceId:token>` header. The token is a Grafana Cloud access policy token with `logs:write` and `traces:write`. Cloudflare sends OTLP over HTTP with JSON, not protobuf.
2. `apps/api/wrangler.jsonc` names both destinations, so they have to exist before it deploys.

The token lives in the destination, never in the repo. Tempo gets the same 5% of traces as Cloudflare (see Sampling).

Logs from the API have `service_name="relayrunner-api"`. Query them by selecting the stream with `{service_name="relayrunner-api"}` and read the line's fields after `| json`.

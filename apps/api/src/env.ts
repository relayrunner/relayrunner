import type { EvaluationParams } from "./workflows/evaluation.ts";
import type { Pipeline } from "cloudflare:pipelines";
import type { ArchivedJob, ArchivedRun } from "./ingest/archive.ts";
import type { AccessEnv } from "@relayrunner/access";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { AgentReports } from "./durable-objects/agent-reports.ts";
import type { BlacksmithSyncer } from "./durable-objects/blacksmith-syncer.ts";
import type { ModalLauncher } from "./durable-objects/modal-launcher.ts";
import type { SandboxRunner } from "./durable-objects/sandbox-runner.ts";
import type { ProviderPool } from "./durable-objects/provider-pool.ts";
import type { ProviderRunner } from "./durable-objects/provider-runner.ts";
import type { ContainerRunner } from "./durable-objects/container-runner.ts";
import type { LintRunner } from "./durable-objects/lint-runner.ts";
import type { MachineLink } from "./durable-objects/machine-link.ts";
import type { PickRunner } from "./durable-objects/pick-runner.ts";
import type { Router } from "./durable-objects/router.ts";
import type { StrandedJob } from "./durable-objects/stranded-job.ts";
import type { ProviderTakeover } from "./durable-objects/provider-takeover.ts";
import type { InstallationTask } from "./github/installation-queue.ts";
import type { TelemetryMessage } from "./telemetry/export.ts";
import type { JobLogMessage } from "./telemetry/logs.ts";
import type { HistoryMessage } from "./history/copy-queue.ts";
import type { OperatorPingMessage } from "./operator/ping-queue.ts";

// Bindings from wrangler.jsonc, plus Worker secrets (`cf workers secrets update`, or .dev.vars locally).
export interface Env extends AccessEnv {
  // The app's database: D1, or Postgres behind D1's API (src/db/connect.ts).
  DB: D1Database;
  // The Postgres database the app is moving to (docs/postgres.md), used in DB's place once
  // APP_DATABASE is "postgres". "d1" is for going back: DB then waits for the last rows from there.
  APP_DB?: Hyperdrive;
  APP_DATABASE?: string;
  // The Postgres database job history is moving to (docs/history-database.md). Optional, so
  // removing the binding turns it off.
  HISTORY?: Hyperdrive;
  // Changed rows to copy there (src/history/copy-queue.ts), wherever HISTORY is bound.
  HISTORY_COPY?: Queue<HistoryMessage>;
  // "on" keeps the one of D1 and APP_DB that the app isn't on a copy of the other (src/postgres-copy).
  // "closing" also readies the copy for the switch (docs/postgres.md).
  APP_DATABASE_COPY?: string;
  // Webhook dead letters (src/ingest/dead-letters.ts), and the queue a replay sends them back to.
  DEAD_LETTERS: R2Bucket;
  WEBHOOK_QUEUE: Queue<WebhookMessage>;
  // This Worker itself, to process webhooks near the database (src/ingest/webhook-handoff.ts).
  // Optional: without it they're processed wherever the queue's consumer runs.
  SELF?: Fetcher;
  // Per-installation work the 15-minute cron hands out (src/github/installation-tasks.ts).
  INSTALLATION_TASKS: Queue<InstallationTask>;
  // Finished runs and jobs as spans, on their way to each workspace's OTLP endpoint
  // (src/telemetry/export.ts).
  TELEMETRY_QUEUE: Queue<TelemetryMessage>;
  // Finished jobs whose logs go to their workspace's OTLP endpoint (src/telemetry/logs.ts).
  JOB_LOG_QUEUE: Queue<JobLogMessage>;
  // Operator pings to post to Slack as they happen (src/operator/ping-queue.ts).
  OPERATOR_PINGS: Queue<OperatorPingMessage>;
  // Alert when more than this many messages are dead-lettered in an hour (src/ingest/dead-letter-alert.ts).
  DEAD_LETTER_ALERT_THRESHOLD?: string;
  // Optional: the ops Slack, an incoming webhook for operator notices; src/operator/notify.ts says
  // which kinds go here. A Worker secret.
  OPERATOR_SLACK_WEBHOOK_URL?: string;
  // Optional: a Slack incoming webhook for feedback alone (#relayrunner-feedback). Unset, feedback
  // goes to the ops Slack. A Worker secret.
  FEEDBACK_SLACK_WEBHOOK_URL?: string;
  // Optional: the RelayRunner Ops Slack app's bot token and signing secret (Worker secrets), and the
  // channel id it posts feedback to (wrangler.jsonc vars). With the token and channel set, feedback
  // posts as the bot instead of through the webhook, and a ✅ on it marks it addressed
  // (src/operator/slack-feedback.ts).
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  FEEDBACK_SLACK_CHANNEL?: string;
  // Test accounts that aren't operators, left out of operator pings: GitHub user ids,
  // comma-separated (wrangler.jsonc vars).
  OPERATOR_PINGS_IGNORE_GITHUB_IDS?: string;
  // Optional: a Claude Code routine's API trigger (fire URL and its token, Worker secrets) that each new
  // piece of feedback starts a triage session on (src/operator/feedback-routine.ts). Unset, nothing is sent.
  FEEDBACK_ROUTINE_URL?: string;
  FEEDBACK_ROUTINE_TOKEN?: string;
  // PostHog project token for the server-side product events (src/operator/product-events.ts). Public, so
  // it's a wrangler.jsonc var; unset, no events are sent.
  POSTHOG_TOKEN?: string;
  // Loops (loops.so) API key, a Worker secret: new signups become Loops contacts for campaign email
  // (src/loops.ts). Unset, nothing is sent.
  LOOPS_API_KEY?: string;
  // Sees each provider evaluation through (src/workflows/evaluation.ts). Optional so tests and
  // evaluations started before it existed take the webhook path instead.
  EVALUATIONS?: Workflow<EvaluationParams>;
  // Basin streams for the CI history archive (archive/README.md): jobs and runs the hourly cleanup
  // deletes from D1 go here first. Optional: unbound, nothing is archived.
  CI_JOBS_ARCHIVE?: Pipeline<ArchivedJob>;
  CI_RUNS_ARCHIVE?: Pipeline<ArchivedRun>;
  PICK_RUNNER: DurableObjectNamespace<PickRunner>;
  ROUTER: DurableObjectNamespace<Router>;
  MACHINE_LINK: DurableObjectNamespace<MachineLink>;
  // Ends a routed job no machine can take (src/routing/stranded-jobs.ts).
  STRANDED_JOB: DurableObjectNamespace<StrandedJob>;
  PROVIDER_TAKEOVER: DurableObjectNamespace<ProviderTakeover>;
  // Container runners (src/routing/container-runner.ts) and the orgs allowed to start them,
  // comma-separated (unset allows none).
  CONTAINER_RUNNER: DurableObjectNamespace<ContainerRunner>;
  CONTAINER_RUNNER_ORGS?: string;
  // Lint check runs for the Checks App (src/checks/lint-check.ts), one container each. Gated by
  // CONTAINER_RUNNER_ORGS too.
  LINT_RUNNER: DurableObjectNamespace<LintRunner>;
  // Blacksmith's CLI in a container, to read a workspace's Blacksmith usage
  // (src/durable-objects/blacksmith-syncer.ts). Optional so tests run without it.
  BLACKSMITH_SYNCER?: DurableObjectNamespace<BlacksmithSyncer>;
  // Modal's SDK in a container, one per workspace, to start runner sandboxes in the workspace's own
  // Modal account (src/durable-objects/modal-launcher.ts), and one SandboxRunner per job on a
  // sandbox provider's label (src/durable-objects/sandbox-runner.ts). Optional so tests run without.
  MODAL_LAUNCHER?: DurableObjectNamespace<ModalLauncher>;
  MODAL_RUNNER?: DurableObjectNamespace<SandboxRunner>;
  // One per runner a Provider API provider accepted, by its label: the online deadline, cancel
  // retries and usage reads (src/durable-objects/provider-runner.ts). Optional so tests run without.
  PROVIDER_RUNNER?: DurableObjectNamespace<ProviderRunner>;
  // One object for the whole balance pool: the machines running on each of its providers, and which
  // of them are full (src/durable-objects/provider-pool.ts). Optional so tests run without.
  PROVIDER_POOL?: DurableObjectNamespace<ProviderPool>;
  // The mock Provider API provider (src/providers/compute/provider-api.ts, relayrunner/mock-provider): its
  // HTTPS base URL (a var) and the key it issued RelayRunner (a secret). Unset turns it off.
  MOCK_PROVIDER_API_URL?: string;
  MOCK_PROVIDER_API_KEY?: string;

  // Per user and agent grant: caps agent-token requests (middleware/session.ts), from the MCP
  // server or a client calling the API directly. Optional so tests run without it.
  AGENT_LIMITER?: RateLimit;
  // One per user and agent grant: the turns its reports take and the days they cover (src/durable-objects/agent-reports.ts).
  // Optional so tests run without it.
  AGENT_REPORTS?: DurableObjectNamespace<AgentReports>;
  // Per IP and path: caps sign-in, device code and agent OAuth requests (routes/auth.ts). Optional
  // so tests run without it.
  AUTH_LIMITER?: RateLimit;

  // Workers AI, for the decision models in src/ai. Optional so tests and local dev run without
  // it; with no binding every AI call answers "off".
  AI?: Ai;
  // The AI Gateway every model call goes through, for its logs, analytics and limits. The binding
  // is already signed in to the account, so the gateway needs no token.
  AI_GATEWAY_ID: string;
  // Per workspace: caps model calls a minute (src/ai/classify.ts), on top of the daily budgets.
  AI_LIMITER?: RateLimit;

  // Cloudflare Flagship, for feature flags (src/flags.ts). Optional so tests run without it; with
  // no binding every flag is off.
  FLAGS?: Flagship;
  // "on" turns every flag on when there's no FLAGS binding: the staging env (docs/staging.md), so
  // flagged work can be tried there before its flag is on anywhere in production.
  FLAGS_ALL_ON?: string;
  // The operator MCP server's list_flags and set_flag (src/operator/flag-admin.ts) use Flagship's
  // REST API, since the binding only evaluates. The token is a Worker secret with Flagship App Write
  // on FLAGSHIP_APP_ID alone (docs/feature-flags.md); the ids are vars. Unset turns the tools off.
  FLAGSHIP_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  FLAGSHIP_APP_ID?: string;

  // Cloudflare Email Sending (src/email.ts). Optional so local dev and tests run without it.
  EMAIL?: SendEmail;
  // Sender address on send.relayrunner.app; must be in the binding's allowed_sender_addresses.
  EMAIL_FROM?: string;
  // Optional: the team inbox for operator alerts; src/operator/notify.ts says which kinds go here.
  // Operators can also get their own copy (src/notifications.ts).
  OPERATOR_ALERT_EMAIL?: string;
  // Optional: the team inbox for feedback (routes/feedback.ts). Operators can also get their own copy.
  FEEDBACK_EMAIL?: string;
  // The dashboard origin links in emails point at. Falls back to BETTER_AUTH_URL.
  DASHBOARD_URL?: string;

  BETTER_AUTH_URL: string;
  // The MCP server's URL (apps/agents): the audience agent access tokens are issued for, and the
  // one Settings › Agents shows.
  AGENTS_MCP_URL: string;
  // The operator MCP server's URL (apps/ops): a second OAuth resource, whose tokens only operators
  // get and only /api/ops accepts (middleware/ops.ts). Unset: no ops tokens, and /api/ops answers 404.
  OPS_MCP_URL?: string;
  // The MCP servers' old host (https://agents.relayrunner.app). Tokens are issued and accepted for
  // the same paths there too, so clients that connected before the move keep working.
  AGENTS_FALLBACK_ORIGIN?: string;
  BETTER_AUTH_SECRET: string;
  // Comma-separated origin patterns of dashboard previews allowed to sign in (see auth.ts).
  PREVIEW_ORIGINS?: string;
  // Parent domain the session cookie is shared on for hosts under it (see auth.ts).
  SESSION_COOKIE_DOMAIN?: string;
  // Staging only: lets coding agents sign in as a member of this GitHub org's workspace
  // (src/routes/staging.ts). Never set in production.
  STAGING_AGENT_ORG?: string;
  // The RelayRunner GitHub App's OAuth credentials, used as Better Auth's GitHub provider.
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_CLIENT_SECRET: string;
  // The App's URL slug (github.com/apps/<slug>), for the "Connect GitHub account" install link.
  GITHUB_APP_SLUG: string;
  // The App's numeric ID and its private key (PKCS#8 PEM, from the Secrets Store). Together they
  // sign the App JWTs that mint installation tokens.
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: SecretsStoreSecret;
  // The separate, opt-in RelayRunner Checks App (lint check runs; webhooks arrive tagged
  // app: "checks"): its ID and private key, like the main App's.
  GITHUB_CHECKS_APP_ID: string;
  GITHUB_CHECKS_APP_PRIVATE_KEY: SecretsStoreSecret;
  // The separate, opt-in RelayRunner Spend App, which reads org billing (Organization
  // Administration: read) so the main App doesn't have to. No webhooks.
  GITHUB_SPEND_APP_ID: string;
  GITHUB_SPEND_APP_PRIVATE_KEY: SecretsStoreSecret;
  // AES-256 key (32 bytes, base64) that encrypts the provider tokens workspaces paste
  // (src/providers/connections/provider-tokens.ts), from the Secrets Store. Optional so tests and local dev run without
  // it; connecting a provider fails until it's set.
  PROVIDER_TOKEN_KEY?: SecretsStoreSecret;
  // The next key version, bound only while rotating (docs/secret-keys.md). When bound, new
  // values are sealed with it and the operator reseal_secrets action moves old ones onto it.
  PROVIDER_TOKEN_KEY_V2?: SecretsStoreSecret;
  // The "RelayRunner" OAuth app on Boat (src/providers/connections/boat-oauth.ts): connecting Boat
  // in one click. The client id is a var; the secret is in the Secrets Store. Without the id, Boat
  // connects only with a pasted API key.
  BOAT_OAUTH_CLIENT_ID?: string;
  BOAT_OAUTH_CLIENT_SECRET?: SecretsStoreSecret;
  // The "RelayRunner" partner app on Groundbox (src/providers/connections/groundbox-oauth.ts):
  // connecting Groundbox in one click. Groundbox's apps are public clients, so there's no secret.
  // Without the id, Groundbox connects only with a pasted API key.
  GROUNDBOX_OAUTH_CLIENT_ID?: string;
  // Stripe (@relayrunner/billing, docs/stripe.md), both from the Secrets Store. The API key (a
  // restricted key, rk_test_... in the sandbox, rk_live_... in live mode) and the signing secret
  // (whsec_...) of the webhook endpoint at /api/stripe/webhook. Until they're created, Stripe calls
  // and the webhook answer STRIPE_NOT_CONFIGURED.
  STRIPE_SECRET_KEY?: SecretsStoreSecret;
  STRIPE_WEBHOOK_SECRET?: SecretsStoreSecret;
  // Logging (src/log.ts). The version every line carries, and optional overrides: LOG_LEVEL
  // (debug, info, warn or error; info by default), LOG_FORMAT (json, or pretty for a terminal) and
  // LOG_ENV (production by default).
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  LOG_LEVEL?: string;
  LOG_FORMAT?: string;
  LOG_ENV?: string;
}

/**
 * What Cloudflare hands a Worker. Its `DB` is D1 even when the app is on Postgres, so it has no
 * type to query with: `withAppDatabase` makes it an `Env` (src/db/connect.ts).
 */
export type Bindings = Omit<Env, "DB"> & { DB: unknown };

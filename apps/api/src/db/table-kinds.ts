// Which D1 tables staging copies from production (docs/staging.md).
//
// Every table in schema.ts is listed here, and table-kinds.test.ts fails when one isn't, so adding
// a table means deciding whether staging needs production's rows:
//
// - "operator": settings operators keep on top of the code (provider overrides, prices, AI
//   settings). `pnpm --filter @relayrunner/api staging:sync --tables` copies these from production
//   to staging, one way, replacing staging's rows.
// - "own": everything else. Customer data (users, workspaces, installations, jobs), sign-in state
//   and keys, and caches a cron refills. Staging keeps its own rows and never reads production's:
//   they belong to the production GitHub App, provider tokens are sealed with production's key,
//   and customer data stays out of an environment that runs unreviewed branches.

export type TableKind = "operator" | "own";

/** Columns to clear when copying a table, because they name a production user. */
export const CLEAR_ON_COPY: Partial<Record<string, string[]>> = {
  ai_setting: ["updated_by"],
};

export const TABLE_KINDS: Record<string, TableKind> = {
  // Operator settings, copied from production.
  provider: "operator",
  price_finding: "operator",
  ai_setting: "operator",

  // Refilled by staging's own crons.
  runner_release: "own",
  price_check: "own",
  // Sealed with each environment's own key.
  provider_api: "own",
  runner_request: "own",
  provider_listed_price: "own",
  lease_price: "own",
  health_issue: "own",
  job_count_hour: "own",
  operator_ping_sent: "own",
  operator_install_ping: "own",

  // Sign-in, sessions and keys. Staging makes its own; production's must never leave it.
  user: "own",
  session: "own",
  account: "own",
  verification: "own",
  jwks: "own",
  device_code: "own",
  oauth_client: "own",
  oauth_resource: "own",
  oauth_client_resource: "own",
  oauth_refresh_token: "own",
  oauth_access_token: "own",
  oauth_consent: "own",
  oauth_client_assertion: "own",
  agent_grant: "own",
  agent_grant_workspace: "own",
  agent_issuer: "own",
  stripe_event: "own",

  // Workspaces, installations and their people.
  workspace: "own",
  workspace_member: "own",
  workspace_invitation: "own",
  workspace_routing_pause: "own",
  workspace_usage_limit: "own",
  workspace_billing: "own",
  balance_credit: "own",
  balance_adjustment: "own",
  auto_top_up: "own",
  receipt: "own",
  purchase: "own",
  balance_hold: "own",
  workspace_plan: "own",
  workspace_usage_month: "own",
  workspace_ai_setting: "own",
  github_installation: "own",
  installation_github_id: "own",
  github_enterprise_organization: "own",
  enterprise_trial: "own",
  included_minutes: "own",
  github_repository: "own",
  run_history_import: "own",
  spend_installation: "own",
  notification_setting: "own",
  notification_workspace_setting: "own",
  notification_email: "own",
  notification_email_link: "own",
  // Its bot tokens and webhooks are sealed with production's key.
  chat_channel: "own",
  chat_failed_job: "own",
  repo_runner_order: "own",
  router_config: "own",
  repo_router: "own",
  workspace_router: "own",
  provider_workspace: "own",
  provider_connection: "own",
  modal_connection: "own",
  telemetry_export: "own",
  log_bucket: "own",
  feedback: "own",
  feedback_email: "own",
  feedback_review: "own",
  feedback_slack_message: "own",
  ops_audit: "own",
  ops_event_subscription: "own",

  machine: "own",
  machine_workspace: "own",
  mac_app_first_use: "own",

  // Jobs, runs and what's derived from them.
  workflow_job: "own",
  native_check_job: "own",
  workflow_run: "own",
  job_timing: "own",
  job_timing_daily: "own",
  cost_day: "own",
  job_count: "own",
  job_count_day: "own",
  job_retry: "own",
  job_type: "own",
  job_type_setting: "own",
  auto_job: "own",
  route_decision: "own",
  route_decision_relay: "own",
  route_decision_hour: "own",
  route_decision_hour_state: "own",
  routed_job_day: "own",
  job_rollup_hour: "own",
  job_rollup_day: "own",
  job_rollup_state: "own",
  job_detail_day: "own",
  job_report_day: "own",
  runner_wait_day: "own",
  activity_event: "own",
  evaluation: "own",
  pull_request: "own",
  pull_request_paths: "own",
  pull_request_test_failures: "own",
  pull_request_test_comment: "own",
  signal_day: "own",

  // Usage and spend.
  actions_usage: "own",
  actions_usage_day: "own",
  actions_usage_reading: "own",
  actions_billing: "own",
  provider_spend_month: "own",
  provider_spend_total: "own",
  provider_reset_day: "own",
  provider_reported_day: "own",
  provider_job_usage: "own",
  provider_daily_usage: "own",
  provider_runner_shape: "own",
  ai_usage_day: "own",
  ai_cache: "own",
};

/** The tables staging copies from production. */
export const OPERATOR_TABLES = Object.entries(TABLE_KINDS)
  .filter(([, kind]) => kind === "operator")
  .map(([name]) => name);

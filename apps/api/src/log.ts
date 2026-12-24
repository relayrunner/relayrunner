/**
 * The API's logger (@relayrunner/log). Every line names an event from API_EVENTS, so a typo fails
 * the typecheck and this list is the catalog of what the API logs. docs/observability.md has the
 * line shape and which events are wide events, the ones dashboards count.
 *
 *   log.info("routing.decision", "job routed", { result: "routed", step: "machine" });
 *
 * Work that spans calls adds its ids once with withLogContext (an entry point) or addLogContext
 * (once they're known), and every line inside carries them.
 */
import { env } from "cloudflare:workers";
import { BILLING_EVENTS } from "@relayrunner/billing/log";
import { createLogger, type Level } from "@relayrunner/log";
import type { Env } from "./env.ts";

export { addLogContext, logContext, withLogContext } from "@relayrunner/log";

const API_EVENTS = [
  // Wide events: one per unit of work, with every field a chart groups or filters by.
  "routing.decision",
  "webhook.processed",
  "machine.dispatch",
  // API requests (src/app.ts, src/errors.ts).
  "http.request_failed",
  // GitHub webhooks (src/ingest/webhook-queue.ts).
  "webhook.dead_lettered",
  // The CI history archive (src/ingest/archive.ts).
  "archive.send_failed",
  "webhook.dead_letter_not_archived",
  // The Router (src/durable-objects/router.ts).
  "router.answer_not_kept",
  "router.asked_again",
  "router.hold_not_dropped",
  "router.requeued",
  "router.routed_uncounted",
  "router.machine_skipped",
  "router.owner_access_unknown",
  "router.pool_label_not_added",
  "router.claimed_by_queued",
  "router.added_job_ended",
  "router.added_job_unchecked",
  "router.queued_jobs_unread",
  "router.running_hold_unsaved",
  "router.running_jobs_unread",
  "router.skip_not_sent",
  "router.spillover_not_sent",
  "router.usage_limited",
  "router.github_refused",
  "router.github_refusal_cleared",
  "router.spend_limited",
  "router.spend_limit_cleared",
  "provider.wait_not_counted",
  "provider.spend_limit_not_checked",
  "github.refusal_not_checked",
  "router.usage_unchecked",
  "router.waiting_count_not_sent",
  "github.runners_unavailable",
  "github.apps_unavailable",
  "provider.health_trial",
  "provider.health_changed",
  "provider.repo_trial",
  "provider.repo_missed",
  "provider.repo_recovered",
  "machine.health_trial",
  "machine.health_changed",
  "machine.health_not_recorded",
  // Everything else, by area.
  "account.deleted",
  "usage.upgrade_unchecked",
  "account.github_grant_revoke_failed",
  "admin.dead_letter_discarded",
  "ops.action_applied",
  "admin.dead_letter_replayed",
  "admin.dead_letters_replayed",
  "admin.price_check_run",
  "admin.price_read_approved",
  "admin.user_deleted",
  "admin.user_role_changed",
  "admin.workspace_deleted",
  "ai.call",
  "checks.failing_tests_comment",
  "checks.failing_tests_failed",
  "checks.pr_files_stopped",
  "checks.pull_request_checked",
  "email.no_binding",
  "email.not_rendered",
  "email.operators_not_read",
  "email.send_failed",
  "email.sent",
  "loops.contact_added",
  "loops.contact_failed",
  "evaluation.cancel_failed",
  "feedback.slack_reaction",
  "feedback.slack_reaction_failed",
  "evaluation.workflow_not_started",
  "evaluation.workflow_not_stopped",
  "github.enterprise_read_failed",
  "github.membership_sync_skipped",
  "github.rate_limit_read_failed",
  "github.repo_checks_failed",
  "github.run_history_failed",
  "github.runner_group_check_failed",
  "installation_task.dropped",
  "installation_task.job_types_failed",
  "installation_task.repo_job_types_failed",
  "installation_task.pr_files_failed",
  "installation_task.retrying",
  "installation_task.usage_month_failed",
  "job_report_day.too_long",
  "machine.connection_taken_over",
  "machine.job",
  "machine.mac_app_first_use_not_saved",
  "machine.job_not_reached_runner",
  "machine.routing_label_not_removed",
  "machine.run_job_not_read",
  "machine.runner_claim_not_checked",
  "machine.runner_job_went_elsewhere",
  "machine.sent_job_not_checked",
  "machine.takeover_not_reported",
  "machine.unsent_runner_not_removed",
  "operator.notice_not_posted",
  "operator.alert_subjects_not_read",
  "operator.health_alerts",
  "operator.health_issues_not_recorded",
  "operator.surge_not_read",
  "operator.digest_blocks_refused",
  "operator.digest_not_sent",
  "operator.ping_not_sent",
  "operator.ping_not_queued",
  "operator.event_webhook_failed",
  "operator.event_webhook_paused",
  "operator.event_subscriptions_unread",
  "operator.uninstall_ping_failed",
  "operator.uninstall_usage_not_read",
  "operator.install_ping_not_held",
  "operator.product_events_not_sent",
  "operator.routed_usage_not_sent",
  "pick.actor_not_found",
  "pick.blocked",
  "pick.check_saving_not_recorded",
  "pick.cleanup_failed",
  "pick.rate_limited",
  "pick.errored",
  "pick.evaluation",
  "pick.gave_up",
  "pick.matrix_unchecked",
  "pick.matrix_unstarted",
  "pick.not_recorded",
  "pick.relay_not_recorded",
  "pick.pinned_job",
  "provider.actions_usage_failed",
  "provider.avrea_unreadable",
  "provider.boat_connect_failed",
  "provider.boat_ci_unreadable",
  "provider.boat_limits_unreadable",
  "provider.boat_me_unreadable",
  "provider.boat_readiness_unreadable",
  "provider.groundbox_connect_failed",
  "provider.groundbox_key_unreadable",
  "provider.groundbox_revoke_failed",
  "provider.groundbox_unreadable",
  "provider.jog_unreadable",
  "provider.health_update_failed",
  "provider.namespace_profiles",
  "provider.price_check",
  "provider.unpriced_labels",
  "provider.sync_failed",
  "provider.sync_not_queued",
  "retry.annotations_unavailable",
  "retry.cap_reached",
  "retry.decision",
  "runner.poll_message_dropped",
  "runner.version_lookup_failed",
  "status.read_failed",
  "stranded.cleanup_failed",
  "stranded.ended",
  "stranded.not_ended",
  "sweep.long_waits_line_not_read",
  "sweep.long_waits_not_confirmed",
  "sweep.orphaned_job_ended",
  "sweep.orphaned_job_failed",
  "sweep.orphaned_jobs",
  "sweep.pick_rescued",
  "sweep.pick_runner_removed",
  "sweep.pick_sweep_failed",
  "sweep.relays_waiting",
  "sweep.unfinished_job_failed",
  "sweep.unfinished_jobs",
  "takeover.checked",
  "takeover.cleanup_failed",
  "takeover.failed",
  "takeover.mistaken_unwatched",
  "takeover.rate_limited",
  "takeover.retrying",
  "telemetry.batch_failed",
  "telemetry.exports_unreadable",
  "telemetry.job_log_failed",
  "telemetry.job_log_not_queued",
  "telemetry.send_failed",
  "telemetry.spans_not_queued",
  "webhook.dead_letters_rising",
  "webhook.last_error_not_recorded",
  "pick.finished",
  "retry.requested",
  "github.membership_sync_failed",
  "github.token_refresh_refused",
  "github.installation_token_minted",
  "github.installation_token_limited",
  "github.token_save_failed",
  "github.authorization_revoked",
  "d1_cache.unreadable",
  "report_cache.put_failed",
  "d1.read_retried",
  "d1.slow_query",
  "object.call_retried",
  "auth.log",
  "flags.evaluation_failed",
  "admin.change",
  "runner.registered_on_org",
  "provider.blacksmith_cli_run",
  "lint.step",
  "container.step",
  "provider.modal_launcher_run",
  "sandbox.step",
  "provider_api.usage",
  "provider_api.start",
  "provider_api.cancel",
  "provider_api.release",
  "provider_api.not_online",
  "provider_api.record_failed",
  "provider_api.stale",
  "provider_api.receipt",
  "provider_api.receipt_failed",
  "provider_api.unbilled",
  "provider_api.no_price",
  "provider_api.usage_ignored",
  "provider_api.over_bound",
  "provider_api.late_usage",
  "provider_api.hold",
  "auto_top_up.attempt_dropped",
  "auto_top_up.card_mismatch",
  "auto_top_up.card_saved",
  "auto_top_up.month_max",
  "auto_top_up.charge_error",
  "auto_top_up.pending",
  "auto_top_up.mismatch",
  "auto_top_up.failed",
  "auto_top_up.check_failed",
  "auto_top_up.detach_failed",
  "auto_top_up.settle_error",
  "provider_api.hold_failed",
  "provider_api.charge_capped",
  "provider_api.route",
  "provider_api.route_released",
  ...BILLING_EVENTS,
] as const;

export type ApiEvent = (typeof API_EVENTS)[number];

const LEVELS: readonly string[] = ["debug", "info", "warn", "error"] satisfies Level[];

export const log = createLogger<ApiEvent>(() => {
  // Read on the first line, once the Worker's bindings exist; tests get an empty env.
  const vars = (env ?? {}) as Partial<Env>;
  return {
    service: "api",
    env: vars.LOG_ENV ?? "production",
    version: vars.CF_VERSION_METADATA?.id,
    level: LEVELS.includes(vars.LOG_LEVEL ?? "") ? (vars.LOG_LEVEL as Level) : "info",
    format: vars.LOG_FORMAT === "pretty" ? "pretty" : "json",
  };
});

/**
 * One `machine.dispatch` line: a job handed to a machine, from its `queued` webhook or from the
 * line of jobs waiting for a slot. `error` when sending threw.
 */
export function logDispatch(fields: {
  source: "webhook" | "waiting_line";
  result: "sent" | "already_sent" | "offline" | "wrong_place" | "error";
  routeId: string;
  machineId: string;
  workspaceId: string;
  jobId?: number;
  sendMs?: number;
  waitMs?: number;
  error?: unknown;
}) {
  const { result } = fields;
  if (result === "sent" || result === "already_sent")
    log.info("machine.dispatch", "job sent to machine", fields);
  else if (result === "error") log.error("machine.dispatch", "job not sent to machine", fields);
  else log.warn("machine.dispatch", "job not sent to machine", fields);
}

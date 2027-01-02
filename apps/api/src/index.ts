import { pollActionsUsage } from "./providers/minutes/actions-billing.ts";
import { syncAppInstallations } from "./github/enterprise.ts";
import { syncSpendInstallations } from "./github/spend-app.ts";
import { app } from "./app.ts";
import { queueName, WEBHOOK_QUEUE, type WebhookMessage } from "@relayrunner/github-webhooks";
import { checkDeadLetterGrowth } from "./ingest/dead-letter-alert.ts";
import { copiesAppDatabase, withAppDatabase } from "./db/connect.ts";
import { createDb, createReplicaDb, type Db } from "./db/index.ts";
import type { Bindings, Env } from "./env.ts";
import { withLogContext } from "./log.ts";
import { purgeOldJobTimings } from "./ingest/job-timings.ts";
import { rebuildJobCounts } from "./ingest/job-counts.ts";
import { buildRouteDecisionHours } from "./ingest/route-decision-hours.ts";
import { enqueueJobRollups, JOB_ROLLUP_DIRTY_HOUR } from "./ingest/job-rollup.ts";
import { applyMark, markRecentDaysDirty } from "./ingest/job-rollup-dirty.ts";
import { rebuildRunnerWaits, runnerWaitsDay } from "./ingest/runner-waits.ts";
import { loadCatalog } from "./providers/catalog/provider-catalog.ts";
import { sendOperatorDigests } from "./operator/operator-digest.ts";
import { enqueueWeeklyDigests } from "./reports/weekly-digest.ts";
import { handleFeedbackEmail } from "./operator/email-feedback.ts";
import { handleOperatorPingBatch, sendOperatorPings } from "./operator/operator-pings.ts";
import { pingOutsizedWorkspaces } from "./operator/outsized-workspaces.ts";
import { pingWaitingWorkspaces } from "./operator/waiting-workspaces.ts";
import { HISTORY_COPY_QUEUE, type HistoryMessage } from "./history/copy-queue.ts";
import { OPERATOR_PINGS_QUEUE, type OperatorPingMessage } from "./operator/ping-queue.ts";
import { sendProductEvents } from "./operator/product-events.ts";
import { sendRoutedUsage } from "./operator/routed-usage-events.ts";
import { checkPrices } from "./providers/prices/price-check.ts";
import { purgeExpiredAiAnswers, purgeOldActivity } from "./ingest/retention.ts";
import { purgeOldWorkflowRuns } from "./reports/runs.ts";
import { releasesToken, syncRunnerReleases } from "./machines/runner-releases.ts";
import { cronWork, runCronTasks, sendHealthAlerts } from "./operator/health-issues.ts";
import { checkIntegrations } from "./operator/integration-issues.ts";
import { checkProviderSyncs } from "./operator/provider-sync-issues.ts";
import { sweepLongWaits } from "./alerts/long-waits.ts";
import { postFailedJobs } from "./alerts/failed-jobs.ts";
import { sweepUnroutable } from "./alerts/routing-issues.ts";
import { sweepRunners } from "./alerts/runner-issues.ts";
import { alertWorkspaces } from "./alerts/workspace-alerts.ts";
import { sweepPicks } from "./routing/pick-sweep.ts";
import { RUNNER_RELEASES_SYNC } from "./routing/runner-protocol.ts";
import { settleUnfinishedJobs } from "./ingest/unfinished-jobs.ts";
import { enqueueSignalRollups } from "./reports/signals.ts";
import { sweepProviderHealth } from "./routing/provider-health.ts";
import {
  purgeOldProviderUsage,
  syncProviderConnections,
} from "./providers/connections/provider-sync.ts";
import { handleInstallationTaskBatch } from "./github/installation-tasks.ts";
import { INSTALLATION_TASK_QUEUE, type InstallationTask } from "./github/installation-queue.ts";
import {
  handleTelemetryBatch,
  TELEMETRY_QUEUE,
  type TelemetryMessage,
} from "./telemetry/export.ts";
import { handleJobLogBatch, JOB_LOG_QUEUE, type JobLogMessage } from "./telemetry/logs.ts";
import { checkWebhookQueue } from "./ingest/webhook-queue-check.ts";
import { handOffWebhooks } from "./ingest/webhook-handoff.ts";
import { handleWebhookBatch } from "./ingest/webhook-queue.ts";
import { wellKnown } from "./auth/well-known.ts";
import { sweepHolds } from "./holds.ts";
import { runAutoTopUps } from "./auto-top-up.ts";

export { AgentReports } from "./durable-objects/agent-reports.ts";
export { ContainerRunner } from "./durable-objects/container-runner.ts";
export { BlacksmithSyncer } from "./durable-objects/blacksmith-syncer.ts";
export { ModalLauncher } from "./durable-objects/modal-launcher.ts";
// The Durable Object binding keeps the name it had when Modal was the only sandbox provider.
export { SandboxRunner as ModalRunner } from "./durable-objects/sandbox-runner.ts";
export { ProviderRunner } from "./durable-objects/provider-runner.ts";
export { LintRunner } from "./durable-objects/lint-runner.ts";
export { MachineLink } from "./durable-objects/machine-link.ts";
export { PickRunner } from "./durable-objects/pick-runner.ts";
export { Router } from "./durable-objects/router.ts";
export { StrandedJob } from "./durable-objects/stranded-job.ts";
export { ProviderTakeover } from "./durable-objects/provider-takeover.ts";
export { EvaluationWorkflow } from "./workflows/evaluation.ts";

// Match the strings in triggers.crons in wrangler.jsonc.
const USAGE_CRON = "*/15 * * * *";
const PRICE_CRON = "30 6 * * *";
const DIGEST_CRON = "20 13 * * *";
const MINUTE_CRON = "* * * * *";

// The 15-minute cron's workspace checks, then the health alerts that are due. The checks finish
// first, so a runner that came back online stays quiet.
function healthAlertTasks(env: Env, db: Db, at: Date) {
  const checks = {
    sweepRunners: cronWork("sweepRunners", () => sweepRunners(env, db, at)),
    sweepUnroutable: cronWork("sweepUnroutable", () => sweepUnroutable(db, at)),
    sweepLongWaits: cronWork("sweepLongWaits", () => sweepLongWaits(env, db, at)),
    sweepProviderHealth: cronWork("sweepProviderHealth", () =>
      sweepProviderHealth(env, at.getTime()),
    ),
  };
  return {
    sweepRunners: () => checks.sweepRunners,
    sweepUnroutable: () => checks.sweepUnroutable,
    sweepLongWaits: () => checks.sweepLongWaits,
    sweepProviderHealth: () => checks.sweepProviderHealth,
    sendHealthAlerts: () =>
      Promise.allSettled(Object.values(checks))
        .then(() => sendHealthAlerts(env, at))
        .then((alerts) => alertWorkspaces(env, db, alerts, at)),
  };
}

type QueueMessage =
  | WebhookMessage
  | InstallationTask
  | TelemetryMessage
  | JobLogMessage
  | OperatorPingMessage
  | HistoryMessage;

async function consume(batch: MessageBatch<QueueMessage>, env: Env) {
  const queue = queueName(batch.queue);
  // Imported here, as in the cron, so that Workers without a history database don't load its driver.
  if (queue === HISTORY_COPY_QUEUE)
    return (await import("./history/backfill.ts")).handleHistoryBatch(
      batch as MessageBatch<HistoryMessage>,
      env,
    );
  const isWebhooks = queue === WEBHOOK_QUEUE;
  if (isWebhooks && (await handOffWebhooks(batch as MessageBatch<WebhookMessage>, env))) return;
  // Webhooks, signal rollups and trace exports work out jobs' providers (environmentFor), so
  // operator-added providers have to be loaded here too, not only for dashboard routes.
  await loadCatalog(createDb(env.DB));
  if (queue === INSTALLATION_TASK_QUEUE)
    return handleInstallationTaskBatch(batch as MessageBatch<InstallationTask>, env);
  if (queue === TELEMETRY_QUEUE)
    return handleTelemetryBatch(batch as MessageBatch<TelemetryMessage>, env);
  if (queue === JOB_LOG_QUEUE) return handleJobLogBatch(batch as MessageBatch<JobLogMessage>, env);
  if (queue === OPERATOR_PINGS_QUEUE)
    return handleOperatorPingBatch(batch as MessageBatch<OperatorPingMessage>, env);
  // Dead letters, and webhooks that couldn't be handed off, which may have been processed all the same.
  return handleWebhookBatch(batch as MessageBatch<WebhookMessage>, env, { repeated: isWebhooks });
}

export default {
  fetch(request, bindings, ctx) {
    const env = withAppDatabase(bindings);
    return wellKnown(request, env) ?? app.fetch(request, env, ctx);
  },
  // GitHub webhooks arrive on a queue from the ingress Worker (apps/webhooks), not over HTTP. The
  // cron's per-installation work, the spans for workspaces' trace exports and the jobs whose logs
  // they export have queues of their own.
  queue(batch, bindings) {
    // The consumers that name their own work (webhooks, installation tasks) replace this.
    return withLogContext({ work: `queue:${batch.queue}` }, () =>
      consume(batch, withAppDatabase(bindings)),
    );
  },
  // Emails to the feedback inbox, from Cloudflare Email Routing.
  async email(message, bindings) {
    await withLogContext({ work: "email" }, () =>
      handleFeedbackEmail(message, withAppDatabase(bindings)),
    );
  },
  // Each cron's tasks, told apart by the cron string; the last branch is the hourly one.
  async scheduled(controller, bindings) {
    const env = withAppDatabase(bindings);
    const at = new Date(controller.scheduledTime);
    const db = createDb(env.DB);
    if (controller.cron === MINUTE_CRON) {
      // Imported here so that Workers without it don't load the Postgres driver.
      const copyDatabase = async () =>
        (await import("./postgres-copy/index.ts")).copyAppDatabase(bindings);
      return runCronTasks(db, {
        checkWebhookQueue: () => checkWebhookQueue(env, at.getTime()),
        // Only where the app's tables are copied between D1 and Postgres (docs/postgres.md).
        ...(copiesAppDatabase(bindings) && { copyDatabase }),
      });
    }
    const archive = { jobs: env.CI_JOBS_ARCHIVE, runs: env.CI_RUNS_ARCHIVE };
    await loadCatalog(db);
    const waitsDay = runnerWaitsDay(at);
    const tasks: Record<string, () => Promise<unknown>> =
      controller.cron === USAGE_CRON
        ? {
            ...healthAlertTasks(env, db, at),
            pollActionsUsage: () => pollActionsUsage(env, at),
            sweepPicks: () => sweepPicks(env),
            postFailedJobs: () => postFailedJobs(env, db, at),
            settleUnfinishedJobs: () => settleUnfinishedJobs(env, at.getTime()),
            sendOperatorPings: () => sendOperatorPings(env, at),
            pingOutsizedWorkspaces: () => pingOutsizedWorkspaces(env, createReplicaDb(env.DB), at),
            pingWaitingWorkspaces: () => pingWaitingWorkspaces(env, db, at),
            sendProductEvents: () => sendProductEvents(env, at),
            buildRouteDecisionHours: () => buildRouteDecisionHours(db, at.getTime()),
            // Imported here so that Workers without a history database don't load its driver.
            ...(env.HISTORY && {
              checkHistoryDb: async () =>
                (await import("./history/index.ts")).checkHistoryDb(env.HISTORY!),
              startBackfill: async () => (await import("./history/backfill.ts")).startBackfill(env),
            }),
            ...(waitsDay !== null && {
              rebuildRunnerWaits: () => rebuildRunnerWaits(createReplicaDb(env.DB), waitsDay),
            }),
          }
        : controller.cron === PRICE_CRON
          ? { checkPrices: () => checkPrices(env, at) }
          : controller.cron === DIGEST_CRON
            ? {
                sendOperatorDigests: () => sendOperatorDigests(env, at),
                enqueueWeeklyDigests: () => enqueueWeeklyDigests(env, at),
              }
            : {
                checkDeadLetterGrowth: () => checkDeadLetterGrowth(env),
                purgeOldJobTimings: () => purgeOldJobTimings(db, at.getTime(), archive),
                rebuildJobCounts: () => rebuildJobCounts(db, at.getTime()),
                sendRoutedUsage: () => sendRoutedUsage(env, at),
                purgeOldWorkflowRuns: () => purgeOldWorkflowRuns(db, at.getTime(), archive),
                purgeOldActivity: () => purgeOldActivity(db),
                ...(env.HISTORY && {
                  tidyHistory: async () =>
                    (await import("./history/copy.ts")).tidyHistory(env, at.getTime()),
                }),
                syncSpendInstallations: () => syncSpendInstallations(env, at),
                syncAppInstallations: () => syncAppInstallations(env, db, at),
                syncProviderConnections: () => syncProviderConnections(env),
                purgeOldProviderUsage: () => purgeOldProviderUsage(db, at),
                purgeExpiredAiAnswers: () => purgeExpiredAiAnswers(db, at.getTime()),
                sweepHolds: () => sweepHolds(db, at.getTime()),
                // Backstop for refills a missed check left due (src/auto-top-up.ts).
                runAutoTopUps: () => runAutoTopUps(env, db),
                enqueueSignalRollups: () => enqueueSignalRollups(env),
                // Once a day, the last days are built again in case a writer changed them unmarked.
                enqueueJobRollups: () =>
                  (at.getUTCHours() === JOB_ROLLUP_DIRTY_HOUR
                    ? applyMark(markRecentDaysDirty(db, at.getTime()))
                    : Promise.resolve()
                  ).then(() => enqueueJobRollups(env, at.getTime())),
                checkIntegrations: () => checkIntegrations(env, db, at),
                checkProviderSyncs: () => checkProviderSyncs(db, at),
                [RUNNER_RELEASES_SYNC]: () =>
                  releasesToken(env, db).then((token) => syncRunnerReleases(db, token)),
              };
    // Each runs even if another throws; a failure still fails the invocation, and one that keeps
    // failing reaches operators (src/operator/health-issues.ts).
    await runCronTasks(db, tasks);
  },
} satisfies ExportedHandler<Bindings, QueueMessage>;

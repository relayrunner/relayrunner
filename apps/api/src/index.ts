import { pollActionsUsage } from "./providers/minutes/actions-billing.ts";
import { syncAppInstallations } from "./github/enterprise.ts";
import { syncSpendInstallations } from "./github/spend-app.ts";
import { app } from "./app.ts";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { checkDeadLetterGrowth } from "./ingest/dead-letter-alert.ts";
import { createDb, createReplicaDb, type Db } from "./db/index.ts";
import type { Env } from "./env.ts";
import { withLogContext } from "./log.ts";
import { purgeOldJobTimings } from "./ingest/job-timings.ts";
import { rebuildJobCounts } from "./ingest/job-counts.ts";
import { enqueueJobRollups, JOB_ROLLUP_DIRTY_HOUR } from "./ingest/job-rollup.ts";
import { applyMark, markRecentDaysDirty } from "./ingest/job-rollup-dirty.ts";
import { rebuildRunnerWaits, runnerWaitsDay } from "./ingest/runner-waits.ts";
import { loadCatalog } from "./providers/catalog/provider-catalog.ts";
import { sendOperatorDigests } from "./operator/operator-digest.ts";
import { enqueueWeeklyDigests } from "./reports/weekly-digest.ts";
import { handleOperatorPingBatch, sendOperatorPings } from "./operator/operator-pings.ts";
import { pingOutsizedWorkspaces } from "./operator/outsized-workspaces.ts";
import { pingWaitingWorkspaces } from "./operator/waiting-workspaces.ts";
import { OPERATOR_PINGS_QUEUE, type OperatorPingMessage } from "./operator/ping-queue.ts";
import { sendProductEvents } from "./operator/product-events.ts";
import { sendRoutedUsage } from "./operator/routed-usage-events.ts";
import { checkPrices } from "./providers/prices/price-check.ts";
import { purgeExpiredAiAnswers, purgeOldActivity } from "./ingest/retention.ts";
import { purgeOldWorkflowRuns } from "./reports/runs.ts";
import { releasesToken, syncRunnerReleases } from "./machines/runner-releases.ts";
import { cronWork, runCronTasks, sendHealthAlerts } from "./operator/health-issues.ts";
import { checkIntegrations } from "./operator/integration-issues.ts";
import { sweepUnroutable } from "./alerts/routing-issues.ts";
import { sweepRunners } from "./alerts/runner-issues.ts";
import { alertWorkspaces } from "./alerts/workspace-alerts.ts";
import { sweepPicks } from "./routing/pick-sweep.ts";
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
import { handleWebhookBatch } from "./ingest/webhook-queue.ts";
import { wellKnown } from "./auth/well-known.ts";
import { sweepHolds } from "./holds.ts";
import { runAutoTopUps } from "./auto-top-up.ts";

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

// Match the second, third and fourth entries of triggers.crons in wrangler.jsonc.
const USAGE_CRON = "*/15 * * * *";
const PRICE_CRON = "30 6 * * *";
const DIGEST_CRON = "20 13 * * *";

// The 15-minute cron's workspace checks, then the health alerts that are due. The checks finish
// first, so a runner that came back online stays quiet.
function healthAlertTasks(env: Env, db: Db, at: Date) {
  const checks = {
    sweepRunners: cronWork("sweepRunners", () => sweepRunners(env, db, at)),
    sweepUnroutable: cronWork("sweepUnroutable", () => sweepUnroutable(db, at)),
  };
  return {
    sweepRunners: () => checks.sweepRunners,
    sweepUnroutable: () => checks.sweepUnroutable,
    sendHealthAlerts: () =>
      Promise.allSettled(Object.values(checks))
        .then(() => sendHealthAlerts(env, at))
        .then((alerts) => alertWorkspaces(env, db, alerts, at)),
  };
}

async function consume(
  batch: MessageBatch<
    WebhookMessage | InstallationTask | TelemetryMessage | JobLogMessage | OperatorPingMessage
  >,
  env: Env,
) {
  // Webhooks, signal rollups and trace exports work out jobs' providers (environmentFor), so
  // operator-added providers have to be loaded here too, not only for dashboard routes.
  await loadCatalog(createDb(env.DB));
  if (batch.queue === INSTALLATION_TASK_QUEUE)
    return handleInstallationTaskBatch(batch as MessageBatch<InstallationTask>, env);
  if (batch.queue === TELEMETRY_QUEUE)
    return handleTelemetryBatch(batch as MessageBatch<TelemetryMessage>, env);
  if (batch.queue === JOB_LOG_QUEUE)
    return handleJobLogBatch(batch as MessageBatch<JobLogMessage>, env);
  if (batch.queue === OPERATOR_PINGS_QUEUE)
    return handleOperatorPingBatch(batch as MessageBatch<OperatorPingMessage>, env);
  return handleWebhookBatch(batch as MessageBatch<WebhookMessage>, env);
}

export default {
  fetch: (request, env, ctx) => wellKnown(request, env) ?? app.fetch(request, env, ctx),
  // GitHub webhooks arrive on a queue from the ingress Worker (apps/webhooks), not over HTTP. The
  // cron's per-installation work, the spans for workspaces' trace exports and the jobs whose logs
  // they export have queues of their own.
  queue(batch, env) {
    // The consumers that name their own work (webhooks, installation tasks) replace this.
    return withLogContext({ work: `queue:${batch.queue}` }, () => consume(batch, env));
  },
  // Every 15 minutes: queue a read of each org's Actions usage from GitHub billing (#116), rescue
  // stuck relay jobs, queue a sweep for leftover pick runners, end routed jobs the Router lost
  // track of (src/routing/pick-sweep.ts), ask GitHub about jobs whose finishing webhook never came
  // (src/ingest/unfinished-jobs.ts), check which hosted provider runner types stopped picking up jobs
  // (src/routing/provider-health.ts), and post the
  // window's rolled-up operator pings to Slack (src/operator/operator-pings.ts) and its product events to PostHog
  // (src/operator/product-events.ts), check shared runners and unroutable jobs for their
  // workspace's alerts (src/alerts), then send the health alerts that are due. Early each day it also
  // rebuilds the last days' runner waits (src/ingest/runner-waits.ts). Hourly: alert when
  // webhook dead letters pile up, send routed usage from the job rollup to PostHog
  // (src/operator/routed-usage-events.ts), drop job timings, workflow runs and Activity rows past retention, reconcile
  // which orgs installed the Spend App (src/github/spend-app.ts) and which enterprises installed the App
  // (src/github/enterprise.ts), and queue a sync of each connected
  // provider account and drop its old usage (src/providers/connections/provider-sync.ts), drop expired cached AI
  // answers (src/ingest/retention.ts), release balance holds no lease closed (src/holds.ts),
  // and queue each installation's
  // signals (src/reports/signals.ts) and job rollup (src/ingest/job-rollup.ts), and save new actions/runner releases (src/machines/runner-releases.ts). Daily: check providers' price pages
  // (src/providers/prices/price-check.ts), post the operator digests to Slack (src/operator/operator-digest.ts),
  // and on Mondays queue each workspace's weekly CI digest email (src/reports/weekly-digest.ts).
  async scheduled(controller, env) {
    const at = new Date(controller.scheduledTime);
    const db = createDb(env.DB);
    const archive = { jobs: env.CI_JOBS_ARCHIVE, runs: env.CI_RUNS_ARCHIVE };
    await loadCatalog(db);
    const waitsDay = runnerWaitsDay(at);
    const tasks: Record<string, () => Promise<unknown>> =
      controller.cron === USAGE_CRON
        ? {
            ...healthAlertTasks(env, db, at),
            pollActionsUsage: () => pollActionsUsage(env, at),
            sweepPicks: () => sweepPicks(env),
            settleUnfinishedJobs: () => settleUnfinishedJobs(env, at.getTime()),
            sendOperatorPings: () => sendOperatorPings(env, at),
            pingOutsizedWorkspaces: () => pingOutsizedWorkspaces(env, createReplicaDb(env.DB), at),
            pingWaitingWorkspaces: () => pingWaitingWorkspaces(env, db, at),
            sendProductEvents: () => sendProductEvents(env, at),
            sweepProviderHealth: () => sweepProviderHealth(env, at.getTime()),
            ...(waitsDay !== null && {
              rebuildRunnerWaits: () => rebuildRunnerWaits(db, waitsDay),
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
                syncRunnerReleases: () =>
                  releasesToken(env, db).then((token) => syncRunnerReleases(db, token)),
              };
    // Each runs even if another throws; a failure still fails the invocation, and one that keeps
    // failing reaches operators (src/operator/health-issues.ts).
    await runCronTasks(db, tasks);
  },
} satisfies ExportedHandler<
  Env,
  WebhookMessage | InstallationTask | TelemetryMessage | JobLogMessage | OperatorPingMessage
>;

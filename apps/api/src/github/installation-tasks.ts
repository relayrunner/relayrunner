/**
 * Per-installation work the crons hand out: reading each account's Actions usage
 * (src/providers/minutes/actions-billing.ts), removing leftover pick runners in each org or repo
 * (src/routing/pick-sweep.ts), and, hourly, syncing each connected provider account (src/providers/connections/provider-sync.ts)
 * and working out each installation's signals (src/reports/signals.ts) and job rollup (src/ingest/job-rollup.ts). The cron only lists the installations and queues one message each, so the
 * work spreads over consumer invocations and runs in parallel instead of in one invocation, one
 * installation after another, that grows with every org that connects.
 *
 * Most kinds record or log their own failures and the next cron run repeats them, so a message
 * that still throws is retried once and then dropped. A weekly digest, a new installation's run
 * history or deleting an uninstalled one runs only once, so it gets ONE_OFF_ATTEMPTS tries with backoff (max_retries in
 * wrangler.jsonc), and one that uses them all opens a `lost` health issue for operators.
 *
 * A task still queued when its installation is uninstalled has nothing to do: it's dropped, and
 * counts as no failure.
 */
import { pollAccount } from "../providers/minutes/actions-billing.ts";
import type { Env } from "../env.ts";
import { removeLeftoverRunnersIn } from "../routing/pick-sweep.ts";
import { syncConnection } from "../providers/connections/provider-sync.ts";
import type { InstallationTask } from "./installation-queue.ts";
import { isUninstalled } from "./installations.ts";
import { createDb, createReplicaDb } from "../db/index.ts";
import { syncPullRequestPaths } from "../checks/pull-request-paths.ts";
import { rollUpSignals } from "../reports/signals.ts";
import { classifyJobTypes } from "../ai/job-type.ts";
import { repoJobTypesHour, syncRepoJobTypes } from "../ai/job-type-settings.ts";
import { type Outcome, recordOutcomes } from "../operator/health-issues.ts";
import { importRunHistory } from "../ingest/run-history.ts";
import { jobRollupTask } from "../ingest/job-rollup.ts";
import { log, withLogContext } from "../log.ts";
import { forgetInstallationTask } from "../operator/admin-delete.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { sendWeeklyDigest } from "../reports/weekly-digest.ts";
import { recordUsageMonth, usageMonthHour } from "../usage-meter.ts";

export function runInstallationTask(env: Env, task: InstallationTask): Promise<void> {
  switch (task.kind) {
    case "actions-usage":
      return pollAccount(env, task.account, new Date(task.at));
    case "pick-sweep":
      return removeLeftoverRunnersIn(env, task.installationId, task.scopes);
    case "provider-sync":
      return syncConnection(env, task.workspaceId, task.provider, new Date(), task.retries);
    case "signals":
      return signals(env, task.installationId);
    case "job-rollup":
      return jobRollupTask(env, task.installationId, task.refillRuns);
    case "run-history":
      return importRunHistory(env, task.installationId);
    case "forget-installation":
      return forgetInstallationTask(env, task.installationId);
    case "weekly-digest":
      return sendWeeklyDigest(env, task.workspaceId, task.from);
  }
}

// Pull request files first, so the rollup sees them. Failing to read them never holds it back.
async function signals(env: Env, installationId: number) {
  const db = createReplicaDb(env.DB);
  await syncPullRequestPaths(env, db, installationId).catch((error) =>
    log.warn("installation_task.pr_files_failed", "pull request files failed", {
      installationId,
      error,
    }),
  );
  await rollUpSignals(db, installationId);
  // Once a day, the usage meter's month so far, never holding the signals back.
  if (usageMonthHour(installationId))
    await recordUsageMonth(env, db, createDb(env.DB), installationId).catch((error) =>
      log.warn("installation_task.usage_month_failed", "usage month not saved", {
        installationId,
        error,
      }),
    );
  // Job types repos set in their relayrunner.yml, every few hours, before the model is asked
  // about the rest.
  if (repoJobTypesHour(installationId))
    await syncRepoJobTypes(env, installationId).catch((error) =>
      log.warn("installation_task.repo_job_types_failed", "repo job types not read", {
        installationId,
        error,
      }),
    );
  // Only while AI is on for the workspace, and never holding the signals back.
  await classifyJobTypes(env, installationId).catch((error) =>
    log.warn("installation_task.job_types_failed", "job types failed", { installationId, error }),
  );
}

/**
 * Handle one batch from the installation task queue. Its messages are separate accounts, so they
 * run together, and each is acked or retried on its own.
 */
export async function handleInstallationTaskBatch(
  batch: MessageBatch<InstallationTask>,
  env: Env,
): Promise<void> {
  const outcomes: Outcome[] = [];
  await Promise.all(
    batch.messages.map(async (msg) => {
      const issue = healthIssue(msg.body);
      // A task nothing repeats has a `lost` issue: it gets more tries, and only its last failure counts.
      const oneOff = issue?.kind === "lost";
      try {
        await withLogContext(
          {
            work: `task:${msg.body.kind}`,
            installationId: "installationId" in msg.body ? msg.body.installationId : undefined,
          },
          () => runInstallationTask(env, msg.body),
        );
        msg.ack();
        if (issue) outcomes.push(issue);
      } catch (error) {
        if (await uninstalled(env, msg.body)) {
          msg.ack();
          if (issue) outcomes.push(issue);
          return;
        }
        const lastTry = msg.attempts >= (oneOff ? ONE_OFF_ATTEMPTS : REPEATED_ATTEMPTS);
        if (issue && (lastTry || !oneOff)) outcomes.push({ ...issue, error });
        if (lastTry) {
          log.error("installation_task.dropped", "installation task dropped after its last try", {
            kind: msg.body.kind,
            attempts: msg.attempts,
            error,
          });
          msg.ack();
          return;
        }
        log.warn("installation_task.retrying", "installation task failed; retrying", {
          kind: msg.body.kind,
          attempts: msg.attempts,
          error,
        });
        msg.retry({ delaySeconds: oneOff ? retryDelaySeconds(msg.attempts) : 60 });
      }
    }),
  );
  // One round trip for the whole batch.
  await recordOutcomes(createDb(env.DB), outcomes);
}

// Whether a failed task's installation is gone. If that can't be read, the failure counts as usual.
async function uninstalled(env: Env, task: InstallationTask) {
  // Deleting what an uninstalled one left is the point of forget-installation, so it tries again.
  if (!("installationId" in task) || task.kind === "forget-installation") return false;
  try {
    return await isUninstalled(createDb(env.DB), task.installationId);
  } catch {
    return false;
  }
}

// Tries for a task the next cron run repeats anyway.
const REPEATED_ATTEMPTS = 2;
// Tries for one that runs only once: with retryDelaySeconds' backoff, about a quarter of an hour.
// The queue's max_retries in wrangler.jsonc allows this many deliveries.
export const ONE_OFF_ATTEMPTS = 6;

// The health issue a task's failures count toward: one per kind and installation, or for a one-off
// task, a `lost` issue its next success clears. Usage polls are per billing account and already
// record their failure for the dashboard, so they're left out.
function healthIssue(task: InstallationTask): Omit<Outcome, "error"> | null {
  if (task.kind === "weekly-digest")
    return { key: `lost:weekly-digest:${task.workspaceId}`, kind: "lost" };
  if (task.kind === "run-history" || task.kind === "forget-installation")
    return { key: `lost:${task.kind}:${task.installationId}`, kind: "lost" };
  return "installationId" in task
    ? { key: `task:${task.kind}:${task.installationId}`, kind: "task" }
    : null;
}

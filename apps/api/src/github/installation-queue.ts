// The queue the crons hand per-installation work to (src/github/installation-tasks.ts runs it). A module
// of its own, so the modules that queue work don't import the one that runs it.
import type { UsageAccount } from "../providers/minutes/actions-billing.ts";
import type { Env } from "../env.ts";
import type { RunnerScope } from "./runners-api.ts";
import type { ProviderSyncTask } from "../providers/connections/provider-sync.ts";

export const INSTALLATION_TASK_QUEUE = "relayrunner-installation-tasks";

export type InstallationTask =
  | { kind: "actions-usage"; account: UsageAccount; at: string }
  // Every org or repo of one installation, so they share its token.
  | { kind: "pick-sweep"; installationId: number; scopes: RunnerScope[] }
  // One connected provider account's usage (src/providers/connections/provider-sync.ts), hourly and after connecting.
  | ProviderSyncTask
  // One installation's last days of signals (src/reports/signals.ts), hourly.
  | { kind: "signals"; installationId: number }
  // One installation's job rollup (src/ingest/job-rollup.ts), hourly while it has work.
  | { kind: "job-rollup"; installationId: number; refillRuns?: boolean }
  // A new installation's recent runs, read from GitHub once (src/ingest/run-history.ts).
  | { kind: "run-history"; installationId: number }
  // What's left of an uninstalled installation (src/operator/admin-delete.ts), until it's all gone.
  | { kind: "forget-installation"; installationId: number }
  // One workspace's weekly CI digest for the week starting at `from` (src/reports/weekly-digest.ts).
  | { kind: "weekly-digest"; workspaceId: string; from: number };

/**
 * The keys of every health issue an installation's tasks can open, for the batch that deletes the
 * installation: no later run would clear them.
 */
export const installationIssueKeys = (installationId: number) =>
  (["pick-sweep", "signals", "job-rollup"] as const)
    .map((kind) => `task:${kind}:${installationId}`)
    .concat(`lost:run-history:${installationId}`, `lost:forget-installation:${installationId}`);

// sendBatch takes at most 100 messages.
const SEND_BATCH = 100;

/**
 * Queues tasks. With `spreadSeconds`, their deliveries are spaced evenly over that many seconds
 * instead of all landing at once, so a cron that fans out to every installation doesn't hit D1
 * in one burst.
 */
export async function enqueueInstallationTasks(
  env: Env,
  tasks: InstallationTask[],
  spreadSeconds = 0,
) {
  const messages = tasks.map((body, i) => {
    const delaySeconds = Math.floor((i * spreadSeconds) / tasks.length);
    return delaySeconds ? { body, delaySeconds } : { body };
  });
  for (let i = 0; i < messages.length; i += SEND_BATCH)
    await env.INSTALLATION_TASKS.sendBatch(messages.slice(i, i + SEND_BATCH));
}

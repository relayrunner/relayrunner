// Tells a workspace's Router when GitHub refused to start one of its GitHub-hosted jobs for the
// account's billing (src/routing/github-refusals.ts), so GitHub steps stop sending it jobs.

import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { Env } from "../env.ts";
import { jobAnnotations } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { log } from "../log.ts";
import { isGitHubHostedLabel } from "../providers/catalog/cloud-providers.ts";
import { billingRefused } from "../routing/github-refusals.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

/**
 * Whether a finished job could be one GitHub refused: a failed GitHub-hosted job no runner ever
 * took. Only those have their annotations read, so a normal failure costs no extra call.
 */
export function maybeRefused(message: JobMessage): boolean {
  const { job } = message;
  return (
    message.action === "completed" &&
    job.conclusion === "failure" &&
    !job.runnerName &&
    job.labels.length > 0 &&
    job.labels.every((label) => isGitHubHostedLabel(label.toLowerCase()))
  );
}

/** On a job's `completed` webhook. Never throws: the job's other bookkeeping is done by then. */
export async function noteGitHubRefusal(
  env: Env,
  message: JobMessage,
  workspaceId: string | null,
): Promise<void> {
  if (!workspaceId || !message.installationId || !maybeRefused(message)) return;
  const { installationId, job } = message;
  try {
    const token = await appInstallationToken(env, installationId);
    const messages = await jobAnnotations(token, message.repository.fullName, job.id);
    if (!billingRefused(messages)) return;
    await env.ROUTER.getByName(workspaceId).githubRefused(
      installationId,
      Date.parse(job.createdAt),
    );
  } catch (error) {
    log.warn("github.refusal_not_checked", "GitHub refusal not checked", { jobId: job.id, error });
  }
}

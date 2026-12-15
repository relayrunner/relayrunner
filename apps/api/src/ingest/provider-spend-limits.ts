// Tells a workspace's Router when a hosted provider refused one of its jobs because the spend
// limit set at the provider was reached (src/routing/provider-spend-limits.ts), so the provider's
// steps stop sending it jobs.

import type { HostedProviderId } from "@relayrunner/providers";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { Env } from "../env.ts";
import { jobAnnotations, jobLogTail } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { log } from "../log.ts";
import {
  REFUSED_LOG_BYTES,
  spendLimitProvider,
  spendLimitRefused,
} from "../routing/provider-spend-limits.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

/**
 * The provider that may have refused a finished job for its spend limit: a failed job on one label
 * of a provider that has such limits, whose own steps never started. Only those are read, so a
 * normal failure costs no extra call.
 */
export function maybeSpendLimited(message: JobMessage): HostedProviderId | null {
  const { job } = message;
  if (message.action !== "completed" || job.conclusion !== "failure" || job.ranSteps === true)
    return null;
  return spendLimitProvider(job.labels);
}

/**
 * Whether the provider refused the job for its spend limit: its annotations (read unless given)
 * say so, or else the end of its log does, which is short since no step ran.
 */
export async function spendLimitedJob(
  token: string,
  repo: string,
  jobId: number,
  key: HostedProviderId,
  annotations?: string[] | null,
): Promise<boolean> {
  const messages = annotations ?? (await jobAnnotations(token, repo, jobId));
  if (spendLimitRefused(key, messages)) return true;
  const tail = await jobLogTail(token, repo, jobId, REFUSED_LOG_BYTES);
  return tail !== null && spendLimitRefused(key, tail.split("\n"));
}

/** On a job's `completed` webhook. Never throws: the job's other bookkeeping is done by then. */
export async function noteProviderSpendLimit(
  env: Env,
  message: JobMessage,
  workspaceId: string | null,
): Promise<void> {
  const key = maybeSpendLimited(message);
  if (!workspaceId || !message.installationId || !key) return;
  const { installationId, job } = message;
  try {
    const token = await appInstallationToken(env, installationId);
    if (!(await spendLimitedJob(token, message.repository.fullName, job.id, key))) return;
    await env.ROUTER.getByName(workspaceId).providerSpendLimited(key, Date.parse(job.createdAt));
  } catch (error) {
    log.warn("provider.spend_limit_not_checked", "provider spend limit not checked", {
      jobId: job.id,
      error,
    });
  }
}

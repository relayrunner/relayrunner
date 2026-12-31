// Hosted provider jobs the provider refuses because the account is capped there. Blacksmith does
// once its spend limit is reached (set to "Block new work"), and people report the same for used-up
// free minutes or an unpaid invoice. It fails each new job in "Set up job", before any of its steps
// runs, with the log line "Blacksmith didn't run this job because Blacksmith services are paused",
// which doesn't say which of those it was. It doesn't queue the job or send it anywhere else.
//
// That isn't an outage: the provider is up and answering. So instead of counting a miss, one
// refused job skips the provider's steps in the workspace (Router.providerSpendLimited, skip reason
// provider_spend_limit), the refused job's relay is re-run so it picks the next step
// (src/routing/refused-retries.ts), and a trial job goes through after the same waits as GitHub's billing
// refusal (src/routing/github-refusals.ts), since an admin can raise the limit at any time and the
// provider's billing period isn't known here.

import { hostedProviderOf, type HostedProviderId } from "@relayrunner/providers";
import { jobAnnotations, jobLogTail } from "../github/actions-api.ts";
import type { WalkOrder } from "./routing.ts";
import type { RefusedWindow } from "./github-refusals.ts";

// What each provider's refused job says, in its annotations or its log.
const SPEND_LIMIT_REFUSALS: Partial<Record<HostedProviderId, RegExp>> = {
  blacksmith: /blacksmith services are paused|spend limit/i,
};

/** The providers whose spend limit can refuse jobs. */
export const SPEND_LIMIT_PROVIDERS = Object.keys(SPEND_LIMIT_REFUSALS) as HostedProviderId[];

/** Whether a provider has a spend limit that can refuse jobs, by its runner order key. */
export const refusesForSpend = (key: string): key is HostedProviderId =>
  key in SPEND_LIMIT_REFUSALS;

/** The provider that can refuse a job on `labels` for its spend limit, or null. */
export function spendLimitProvider(labels: string[]): HostedProviderId | null {
  const key = labels.length === 1 ? hostedProviderOf(labels[0]!) : null;
  return key && refusesForSpend(key) ? key : null;
}

/** Whether text from a job (annotations or log lines) says the provider refused it for its spend limit. */
export function spendLimitRefused(key: HostedProviderId, text: string[]): boolean {
  const pattern = SPEND_LIMIT_REFUSALS[key];
  return !!pattern && text.some((line) => pattern.test(line));
}

// How much of a refused job's log is read when its annotations don't say why. A refused job never
// ran a step, so its whole log is a few lines.
const REFUSED_LOG_BYTES = 16 * 1024;

/**
 * Whether the provider refused the job for its spend limit: its annotations (read unless given)
 * say so, or else the end of its log does.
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

/** The order with a provider's steps skipping the job while its spend limit refuses jobs. */
export function spendLimitedOrder(
  order: WalkOrder,
  limited: Map<string, RefusedWindow>,
): WalkOrder {
  if (limited.size === 0) return order;
  return {
    ...order,
    steps: order.steps.map((step) => {
      const window = limited.get(step.key);
      return window ? { ...step, providerSpendLimit: window } : step;
    }),
  };
}

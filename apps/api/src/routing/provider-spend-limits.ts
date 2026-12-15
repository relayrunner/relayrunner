// Hosted provider jobs the provider refuses because the customer's own spend limit there was
// reached. Blacksmith's spend limit, set to "Block new work", fails each new job before any of its
// steps runs, with a log line saying the spend limit was reached. It doesn't queue the job or send
// it anywhere else, and it bills nothing for it.
//
// That isn't an outage: the provider is up and answering. So instead of counting a miss, one
// refused job skips the provider's steps in the workspace (Router.providerSpendLimited, skip reason
// provider_spend_limit), the refused job's relay is re-run so it picks the next step
// (src/routing/retries.ts), and a trial job goes through after the same waits as GitHub's billing
// refusal (src/routing/github-refusals.ts), since an admin can raise the limit at any time and the
// provider's billing period isn't known here.

import { hostedProviderOf, type HostedProviderId } from "@relayrunner/providers";
import type { WalkOrder } from "./routing.ts";
import type { RefusedWindow } from "./github-refusals.ts";

// What each provider's refused job says, in its annotations or its log.
const SPEND_LIMIT_REFUSALS: Partial<Record<HostedProviderId, RegExp>> = {
  blacksmith: /spend limit/i,
};

/** The provider that can refuse a job on `labels` for its spend limit, or null. */
export function spendLimitProvider(labels: string[]): HostedProviderId | null {
  if (labels.length !== 1) return null;
  const key = hostedProviderOf(labels[0]!);
  return key && SPEND_LIMIT_REFUSALS[key] ? key : null;
}

/** Whether a provider has a spend limit that can refuse jobs, by its runner order key. */
export const refusesForSpend = (key: string): key is HostedProviderId =>
  key in SPEND_LIMIT_REFUSALS;

/** Whether text from a job (annotations or log lines) says the provider refused it for its spend limit. */
export function spendLimitRefused(key: HostedProviderId, text: string[]): boolean {
  const pattern = SPEND_LIMIT_REFUSALS[key];
  return !!pattern && text.some((line) => pattern.test(line));
}

// How much of a refused job's log is read when its annotations don't say why. A refused job never
// ran a step, so its whole log is a few lines.
export const REFUSED_LOG_BYTES = 16 * 1024;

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

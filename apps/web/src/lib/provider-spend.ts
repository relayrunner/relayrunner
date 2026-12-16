import type { HostedProviderId } from "@relayrunner/providers";
import { isOneTimeLimit, type RunnerStep } from "@relayrunner/runner-order";
import { api } from "./api";

type ByProvider = Partial<Record<HostedProviderId, number>>;

/**
 * What the workspace's GitHub account has spent on each priced provider, at list prices, in
 * dollars (GET /api/providers/spend): this month, and against each one-time limit since it was
 * last reset. A provider with nothing spent is left out. The Router shows it against each step's
 * spend cap. GitHub-hosted's spend is its billed netAmount in GET /api/usage/actions.
 */
export type ProviderSpend = { month: ByProvider; totals: ByProvider };

/** What a step's spend cap counts: its spend since the last reset for a one-time limit, else the month's. */
export const stepSpend = (spend: ProviderSpend, step: RunnerStep) =>
  (isOneTimeLimit(step) ? spend.totals : spend.month)[step.key as HostedProviderId];

export function getProviderSpend(): Promise<ProviderSpend> {
  return api<{ spend: ByProvider; totals?: ByProvider }>("/providers/spend").then(
    ({ spend, totals = {} }) => ({ month: spend, totals }),
  );
}

/** Starts a provider's one-time limit over at $0. Owners and admins. */
export function resetProviderSpend(workspaceId: string, provider: HostedProviderId) {
  return api<{ provider: string; previousUsd: number }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/spend-totals/${provider}/reset`,
    { method: "POST" },
  );
}

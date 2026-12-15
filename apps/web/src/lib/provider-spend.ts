import type { HostedProviderId } from "@relayrunner/providers";
import { isCredit, type RunnerStep } from "@relayrunner/runner-order";
import { api } from "./api";

type ByProvider = Partial<Record<HostedProviderId, number>>;

/**
 * What the workspace's GitHub account has spent on each priced provider, at list prices, in
 * dollars (GET /api/providers/spend): this month, and against each one-time credit since it was
 * last reset. A provider with nothing spent is left out. The Router shows it against each step's
 * spend cap. GitHub-hosted's spend is its billed netAmount in GET /api/usage/actions.
 */
export type ProviderSpend = { month: ByProvider; credits: ByProvider };

/** What a step's spend cap counts: its credit's spend for a one-time credit, else the month's. */
export const stepSpend = (spend: ProviderSpend, step: RunnerStep) =>
  (isCredit(step) ? spend.credits : spend.month)[step.key as HostedProviderId];

export function getProviderSpend(): Promise<ProviderSpend> {
  return api<{ spend: ByProvider; credits?: ByProvider }>("/providers/spend").then(
    ({ spend, credits = {} }) => ({ month: spend, credits }),
  );
}

/** Starts a provider's one-time credit over at $0. Owners and admins. */
export function resetSpendCredit(workspaceId: string, provider: HostedProviderId) {
  return api<{ provider: string; previousUsd: number }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/spend-credits/${provider}/reset`,
    { method: "POST" },
  );
}

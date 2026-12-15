import type { HostedProviderId } from "@relayrunner/providers";
import type { RunnerStep } from "@relayrunner/runner-order";
import { api } from "./api";

/**
 * What the workspace's GitHub account has spent on each priced provider, at list prices, in
 * dollars (GET /api/providers/spend): this month under the provider's id, and against a one-time
 * credit since it was last reset under `<id>:credit` (spendKey). A provider with nothing spent is
 * left out. The Router shows it against each step's spend cap. GitHub-hosted's spend is its billed
 * netAmount in GET /api/usage/actions.
 */
export type ProviderSpend = Partial<Record<string, number>>;

/** Where a step's spend is in ProviderSpend: its credit's for a one-time credit, else the month's. */
export const spendKey = (step: RunnerStep) =>
  "spendLimit" in step && step.spendLimit?.once ? `${step.key}:credit` : step.key;

export function getProviderSpend(): Promise<ProviderSpend> {
  return api<{
    spend: Partial<Record<HostedProviderId, number>>;
    credits?: Partial<Record<HostedProviderId, number>>;
  }>("/providers/spend").then(({ spend, credits = {} }) => ({
    ...spend,
    ...Object.fromEntries(Object.entries(credits).map(([key, usd]) => [`${key}:credit`, usd])),
  }));
}

/** Starts a provider's one-time credit over at $0. Owners and admins. */
export function resetSpendCredit(workspaceId: string, provider: HostedProviderId) {
  return api<{ provider: string; usd: number; previousUsd: number }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/spend-credits/${provider}/reset`,
    { method: "POST" },
  );
}

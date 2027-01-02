import type { HostedProviderId } from "@relayrunner/providers";
import { isFreeMinutesProvider } from "@relayrunner/runner-order";
import { api } from "./api";
import { freeMinutesQuery } from "./free-minutes";
import { queryClient } from "./query";

type ByProvider = Partial<Record<HostedProviderId, number>>;

/**
 * What the workspace's GitHub account has spent on each priced provider, at list prices, in
 * dollars (GET /api/providers/spend): this month, and against each one-time limit since it was
 * last reset. A provider with nothing spent is left out. The Router shows it against each step's
 * spend cap. GitHub-hosted's spend is its billed netAmount in GET /api/usage/actions.
 */
export type ProviderSpend = {
  month: ByProvider;
  totals: ByProvider;
  /** What connected providers billed the account themselves this month, past any free minutes. */
  billed?: ByProvider;
  /** What one of each provider's free minutes is worth, at list price. */
  freeMinuteUsd?: ByProvider;
  /** The day of the month each provider's month starts on (UTC), where it isn't the 1st. */
  resetDays?: ByProvider;
  /** The day a connected provider says its month starts on, which counts unless another was picked. */
  reportedDays?: ByProvider;
};

export function getProviderSpend(): Promise<ProviderSpend> {
  return api<Omit<ProviderSpend, "month" | "totals"> & { spend: ByProvider; totals?: ByProvider }>(
    "/providers/spend",
  ).then(({ spend, totals = {}, ...days }) => ({ month: spend, totals, ...days }));
}

/** Starts a provider's one-time limit over at $0. Owners and admins. */
export function resetProviderSpend(workspaceId: string, provider: HostedProviderId) {
  return api<{ provider: string; previousUsd: number }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/spend-totals/${provider}/reset`,
    { method: "POST" },
  );
}

/**
 * Sets the day of the month a provider's free minutes and spend cap reset on. The day the provider
 * reports goes back to following it. Owners and admins.
 */
export async function setResetDay(workspaceId: string, provider: HostedProviderId, day: number) {
  const result = await api<{ day: number; previous: number; resetsAt: string }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/reset-days/${provider}`,
    { method: "PUT", body: JSON.stringify({ day }) },
  );
  // The old period's count, even one still in flight, can't predict the next runner.
  if (isFreeMinutesProvider(provider)) void queryClient.resetQueries(freeMinutesQuery(provider));
  return result;
}

// Provider connections for the dev preview (lib/sample/answers.ts), like GET
// /api/providers/connections.
import {
  BILLING_PROVIDER_IDS,
  BILLING_PROVIDERS,
  defaultBillingOptions,
} from "@relayrunner/providers";
import type { ProviderConnection } from "../provider-connections.ts";
import { sampleLanes, tally } from "./ledger.ts";

/** Previews without an API: Depot connected and synced, the others not. */
export function sampleConnections(): { connections: ProviderConnection[] } {
  const depot = tally(sampleLanes(30).filter((lane) => lane.runner.provider === "depot"));
  return {
    connections: BILLING_PROVIDER_IDS.map((provider) => ({
      provider,
      connected: provider === "depot",
      tokenHint: provider === "depot" ? "x7Qa" : null,
      accountName: provider === "depot" ? "acme" : null,
      options: defaultBillingOptions(provider),
      lastSyncedAt: provider === "depot" ? new Date(Date.now() - 12 * 60_000).toISOString() : null,
      failure: null,
      error: null,
      failedAt: null,
      keyEndsAt: null,
      recent:
        provider === "depot"
          ? { jobs: depot.runs, billableMinutes: depot.minutes, costUsd: null }
          : { jobs: 0, billableMinutes: 0, costUsd: null },
      thisMonth: BILLING_PROVIDERS[provider].monthTotals ? { minutes: 0, costUsd: null } : null,
    })),
  };
}

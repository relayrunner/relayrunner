import type { BillingProviderId } from "@relayrunner/providers";
import { queryOptions } from "@tanstack/react-query";
import { api } from "@/lib/api";
/** One provider on Settings → Providers (GET /api/providers/connections). Never the token. */
export type ProviderConnection = {
  provider: BillingProviderId;
  connected: boolean;
  tokenHint: string | null;
  accountName: string | null;
  options: Record<string, string>;
  lastSyncedAt: string | null;
  failure: "token_rejected" | "error" | null;
  error: string | null;
  failedAt: string | null;
  recent: { jobs: number; billableMinutes: number; costUsd: number | null };
  /** This month so far, from a provider that reports only month totals; null for the others. */
  thisMonth: { minutes: number; costUsd: number | null } | null;
};

export type TestResult = {
  ok: boolean;
  error?: string;
  message?: string;
  connection: ProviderConnection;
};

export function listConnections() {
  return api<{
    connections: ProviderConnection[];
    /** Providers that connect in one trip through their own sign-in, besides a pasted token. */
    signIn?: BillingProviderId[];
  }>("/providers/connections");
}

/** The providers whose token was refused, for the Router's steps; empty when it can't be read. */
export const rejectedTokensQuery = queryOptions({
  queryKey: ["provider-connections", "rejected"],
  queryFn: () =>
    listConnections()
      .then(({ connections }) =>
        connections.filter((c) => c.failure === "token_rejected").map((c) => c.provider),
      )
      .catch((): BillingProviderId[] => []),
  staleTime: 30_000,
});

/** The full-page trip to a provider's own sign-in ("Connect with Boat"), coming back to `next`. */
export const signInConnectUrl = (provider: BillingProviderId, next: string) =>
  `/api/providers/${provider}/connect?${new URLSearchParams({ next })}`;

export function connectProvider(provider: string, token: string, options: Record<string, string>) {
  return api<ProviderConnection>(`/providers/${provider}/connection`, {
    method: "PUT",
    body: JSON.stringify({ token, options }),
  });
}

export function testConnection(provider: string) {
  return api<TestResult>(`/providers/${provider}/connection/test`, { method: "POST", body: "{}" });
}

export function removeConnection(provider: string) {
  return api<ProviderConnection>(`/providers/${provider}/connection`, { method: "DELETE" });
}

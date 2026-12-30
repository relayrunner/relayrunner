import {
  BILLING_PROVIDER_IDS,
  BILLING_PROVIDERS,
  type BillingProviderId,
} from "@relayrunner/providers";
import type { ProviderDisconnect } from "@relayrunner/api-types";
import { queryOptions } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { SIGN_UP_URL } from "@/lib/demo";
/** One provider's connection (GET /api/providers/connections). Never the token. */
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
  /** The latest the key can work, when the provider ends it by itself on the account's plan. */
  keyEndsAt: string | null;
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

/**
 * Whether the provider refused a key that should still work. One that ends by itself on the account's
 * plan is expected to, and the Router goes on without it.
 */
export const isRejected = (connection: Pick<ProviderConnection, "failure" | "keyEndsAt">) =>
  connection.failure === "token_rejected" && !connection.keyEndsAt;

/**
 * What the Router's steps say about the connections: the providers whose token was refused, and the
 * ones that get one job at a time without a key that shows more. Neither when it can't be read.
 */
export const stepConnectionsQuery = queryOptions({
  queryKey: ["provider-connections", "steps"],
  queryFn: () =>
    listConnections()
      .then(({ connections }) => ({
        rejected: connections.filter(isRejected).map((c) => c.provider),
        oneJob: BILLING_PROVIDER_IDS.filter(
          (id) =>
            BILLING_PROVIDERS[id].oneJobWithoutKey &&
            !connections.some(
              (c) =>
                c.provider === id && c.connected && !c.keyEndsAt && c.failure !== "token_rejected",
            ),
        ),
      }))
      .catch((): { rejected: BillingProviderId[]; oneJob: BillingProviderId[] } => ({
        rejected: [],
        oneJob: [],
      })),
  staleTime: 30_000,
});

/** The last day a key that ends by itself can work: "January 5". */
export const keyEndsOn = (endsAt: string) =>
  new Date(endsAt).toLocaleDateString("en-US", { month: "long", day: "numeric" });

/** The full-page trip to a provider's own sign-in ("Connect with Boat"), coming back to `next`. */
export const signInConnectUrl = (provider: BillingProviderId, next: string) =>
  import.meta.env.DEMO
    ? SIGN_UP_URL
    : `/api/providers/${provider}/connect?${new URLSearchParams({ next })}`;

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

const disconnectPath = (workspaceId: string, provider: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/providers/${provider}/disconnect`;

/** What disconnecting a provider would change, without changing it. */
export function previewDisconnect(workspaceId: string, provider: string) {
  return api<ProviderDisconnect>(disconnectPath(workspaceId, provider));
}

/** Takes a provider out of every runner order and deletes its token. Past jobs stay. */
export function disconnectProvider(workspaceId: string, provider: string) {
  return api<ProviderDisconnect>(disconnectPath(workspaceId, provider), {
    method: "POST",
    body: "{}",
  });
}

/** Where the GitHub account's installed apps are listed, to uninstall a provider's. */
export const githubAppsUrl = (account: { accountLogin: string; accountType: string } | undefined) =>
  account?.accountType === "Organization"
    ? `https://github.com/organizations/${encodeURIComponent(account.accountLogin)}/settings/installations`
    : "https://github.com/settings/installations";

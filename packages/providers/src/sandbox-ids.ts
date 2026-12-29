// The sandbox providers' ids (see sandbox.ts), kept apart so code that only needs to tell a sandbox
// provider's key apart doesn't bring the rest of sandbox.ts into the dashboard's first load.

/** The sandbox providers, in the order the dashboard offers them. */
export const SANDBOX_PROVIDER_IDS = ["modal", "mock"] as const;
export type SandboxProviderId = (typeof SANDBOX_PROVIDER_IDS)[number];

export const isSandboxProvider = (key: string): key is SandboxProviderId =>
  (SANDBOX_PROVIDER_IDS as readonly string[]).includes(key);

/**
 * The sandbox providers that implement RelayRunner's Provider API. RelayRunner asks one for a
 * runner while it picks, and only sends the job there once the provider accepts
 * (apps/api/src/routing/api-provider-pick.ts). The others start their sandbox once GitHub queues the
 * job.
 */
export const API_PROVIDER_IDS = ["mock"] as const satisfies readonly SandboxProviderId[];
export type ApiProviderId = (typeof API_PROVIDER_IDS)[number];

export const isApiProvider = (key: string): key is ApiProviderId =>
  (API_PROVIDER_IDS as readonly string[]).includes(key);

/**
 * The step for the balance pool: jobs paid from the workspace's balance, on whichever of
 * RelayRunner's own provider accounts has room (apps/api/src/routing/balance-pool.ts). It's a step
 * in the runner order and the name in its jobs' labels, not a provider.
 */
export const POOL_KEY = "balance";

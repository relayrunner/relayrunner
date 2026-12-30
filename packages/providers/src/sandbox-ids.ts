// The sandbox providers' ids (see sandbox.ts), kept apart so code that only needs to tell a sandbox
// provider's key apart doesn't bring the rest of sandbox.ts into the dashboard's first load.

/** The sandbox providers, in the order the dashboard offers them. */
export const SANDBOX_PROVIDER_IDS = ["modal", "mock", "pcplace"] as const;
export type SandboxProviderId = (typeof SANDBOX_PROVIDER_IDS)[number];

export const isSandboxProvider = (key: string): key is SandboxProviderId =>
  (SANDBOX_PROVIDER_IDS as readonly string[]).includes(key);

/**
 * The sandbox providers RelayRunner leases machines from on its own account, paid from the
 * workspace's balance, through the adapter in their catalog folder: the mock, which implements the
 * Provider API, and PC Place, whose adapter calls its own API. The Router only sends a job to one
 * that can take it (apps/api/src/routing/api-provider-pick.ts). The others start their sandbox in
 * the workspace's own account.
 */
export const API_PROVIDER_IDS = ["mock", "pcplace"] as const satisfies readonly SandboxProviderId[];
export type ApiProviderId = (typeof API_PROVIDER_IDS)[number];

/**
 * The Balance step: jobs paid from the workspace's balance, where RelayRunner chooses the provider.
 * It's a step in the runner order, not a provider: its jobs' labels name the provider they went to.
 */
export const BALANCE_KEY = "balance";

/** The providers the Balance step sends jobs to, in the order the Router tries them. */
export const BALANCE_STEP_PROVIDERS = ["mock"] as const satisfies readonly ApiProviderId[];

export const isApiProvider = (key: string): key is ApiProviderId =>
  (API_PROVIDER_IDS as readonly string[]).includes(key);

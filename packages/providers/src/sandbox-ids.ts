// The sandbox providers' ids (see sandbox.ts), kept apart so code that only needs to tell a sandbox
// provider's key apart doesn't bring the rest of sandbox.ts into the dashboard's first load.

/** The sandbox providers, in the order the dashboard offers them. */
export const SANDBOX_PROVIDER_IDS = ["modal", "mock"] as const;
export type SandboxProviderId = (typeof SANDBOX_PROVIDER_IDS)[number];

export const isSandboxProvider = (key: string): key is SandboxProviderId =>
  (SANDBOX_PROVIDER_IDS as readonly string[]).includes(key);

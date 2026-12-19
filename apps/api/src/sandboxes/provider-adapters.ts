// The adapter (@relayrunner/provider-adapter) each provider's runners are leased through. The
// Router and the ProviderRunner (src/durable-objects/provider-runner.ts) only ever call a provider
// through one of these. They come from the catalog: each provider folder's adapter.ts
// (providers/catalog/<id>/adapter.ts), which for a provider that implements the Provider API is just
// the shared providerApiAdapter().
import type { ProviderAdapter } from "@relayrunner/provider-adapter";
import { ADAPTERS, type AdapterId } from "@relayrunner/provider-catalog/adapters";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { providerApiSandbox } from "./provider-api.ts";

// Typed this way, an adapter folder that isn't a provider RelayRunner knows fails to compile.
const ADAPTER_IDS: readonly SandboxProviderId[] = Object.keys(ADAPTERS) as AdapterId[];

const adapterOf = (provider: SandboxProviderId): ProviderAdapter<unknown> | null =>
  ADAPTER_IDS.includes(provider)
    ? (ADAPTERS[provider as AdapterId] as ProviderAdapter<unknown>)
    : null;

/** A provider's adapter, the credentials to call it with, and the workspace's customer id there. */
export interface ProviderConnection<Account = unknown> {
  adapter: ProviderAdapter<Account>;
  account: Account;
  customer: string;
}

/**
 * How to reach the provider for a workspace, or null when RelayRunner can't. Every adapter today
 * speaks the Provider API, so the account is the provider's Provider API connection.
 */
export async function providerConnection(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
  workspaceId: string,
): Promise<ProviderConnection | null> {
  const adapter = adapterOf(provider);
  if (!adapter) return null;
  const account = await providerApiSandbox(provider).account(env, db, workspaceId);
  return account ? { adapter, account, customer: account.customer } : null;
}

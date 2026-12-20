// The adapter (@relayrunner/provider-adapter) each provider's runners are leased through. The
// Router and the ProviderRunner (src/durable-objects/provider-runner.ts) only ever call a provider
// through one of these. They come from the catalog: each provider folder's adapter.ts
// (providers/catalog/<id>/adapter.ts), which for a provider that implements the Provider API is just
// the shared providerApiAdapter(). Any other adapter knows its provider's API itself, so it only
// needs the key the provider saved in its console.
import type { AdapterAccount, ProviderAdapter } from "@relayrunner/provider-adapter";
import { providerApiAdapter } from "@relayrunner/provider-adapter/provider-api";
import { ADAPTERS, type AdapterId } from "@relayrunner/provider-catalog/adapters";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { providerApiCredentials } from "../connections/provider-api-config.ts";
import { customerId, providerApiAccount } from "./provider-api.ts";

// The catalog can hold an adapter for a provider the Router doesn't send jobs to yet, such as
// Groundbox while it's being tried out: only a sandbox provider's adapter is ever reached here.
const ADAPTER_IDS = Object.keys(ADAPTERS) as AdapterId[];

const adapterOf = (provider: SandboxProviderId): ProviderAdapter<unknown> | null =>
  (ADAPTER_IDS as string[]).includes(provider)
    ? (ADAPTERS[provider as AdapterId] as ProviderAdapter<unknown>)
    : null;

/**
 * How a provider's compute is called, which decides what its console asks for: `api` (the Provider
 * API spec, or no adapter yet) needs a base URL and a key, `adapter` (its own adapter) only a key.
 */
export type ComputeKind = "api" | "adapter";

export function computeKind(provider: string): ComputeKind {
  const adapter = adapterOf(provider as SandboxProviderId);
  return !adapter || adapter === providerApiAdapter() ? "api" : "adapter";
}

/** A provider's adapter, the credentials to call it with, and the workspace's customer id there. */
export interface ProviderConnection<Account = unknown> {
  adapter: ProviderAdapter<Account>;
  account: Account;
  customer: string;
}

/**
 * How to reach the provider for a workspace, or null when RelayRunner can't: the Provider API
 * connection for a spec provider, or the console's key (an AdapterAccount) for any other adapter.
 */
export async function providerConnection(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
  workspaceId: string,
): Promise<ProviderConnection | null> {
  const adapter = adapterOf(provider);
  if (!adapter) return null;
  if (computeKind(provider) === "adapter") {
    const saved = await providerApiCredentials(db, env, provider).catch(() => null);
    if (!saved) return null;
    const account: AdapterAccount = {
      key: saved.key,
      customer: await customerId(provider, workspaceId),
    };
    return { adapter, account, customer: account.customer };
  }
  const account = await providerApiAccount(env, db, provider, workspaceId);
  return account ? { adapter, account, customer: account.customer } : null;
}

// The adapter (@relayrunner/provider-adapter) each provider's runners are leased through. The
// Router and the ProviderRunner (src/durable-objects/provider-runner.ts) only ever call a provider
// through one of these, so a provider with its own API can be added as an adapter instead of
// implementing the Provider API. Every provider here implements the Provider API today, so they
// all run through apiAdapter.
import type { ProviderAdapter } from "@relayrunner/provider-adapter";
import { apiAdapter } from "@relayrunner/provider-adapter/api";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { providerApiAdapter, type ProviderApiAccount } from "./provider-api.ts";

const ADAPTERS: Partial<Record<SandboxProviderId, ProviderAdapter<ProviderApiAccount>>> = {
  mock: apiAdapter,
};

/** A provider's adapter, the credentials to call it with, and the workspace's customer id there. */
export interface ProviderConnection<Account = unknown> {
  adapter: ProviderAdapter<Account>;
  account: Account;
  customer: string;
}

/** How to reach the provider for a workspace, or null when RelayRunner can't. */
export async function providerConnection(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
  workspaceId: string,
): Promise<ProviderConnection | null> {
  const adapter = ADAPTERS[provider];
  if (!adapter) return null;
  const account = await providerApiAdapter(provider).account(env, db, workspaceId);
  return account
    ? { adapter: adapter as ProviderAdapter<unknown>, account, customer: account.customer }
    : null;
}

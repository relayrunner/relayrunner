// The rules for how far a workspace has set up a provider, shared by the dashboard's provider pages
// (apps/web/src/features/provider/setup.ts) and the agents' setup status
// (apps/api/src/providers/connections/provider-setup.ts), so both always agree.
import { isBillingProvider } from "./billing.ts";
import { isApiProvider, isSandboxProvider } from "./sandbox-ids.ts";

/** A provider's account link: connected, rejected (it stopped accepting the token), or none. */
export type AccountState = "connected" | "rejected" | "none";

export interface SetupFacts {
  /** The provider GitHub Apps the org installed, or null when GitHub can't say. */
  apps: readonly string[] | null;
  /** Jobs already ran on it, so its app must be installed. */
  ran: boolean;
  /** A billing provider's saved account link, if any. */
  connection?: { connected: boolean; failure: string | null };
  /** A sandbox provider's own account (Modal's token) is connected. */
  sandboxConnected?: boolean;
}

export interface SetupParts {
  /**
   * Its GitHub App: true when installed or jobs ran there, false when not, null when GitHub can't
   * say. Undefined when it needs none: GitHub's own runners, and sandbox providers, which
   * RelayRunner starts runners in itself.
   */
  app?: boolean | null;
  /** Its account link, or undefined for a provider with none to make. */
  account?: AccountState;
}

export function setupParts(provider: string, facts: SetupFacts): SetupParts {
  // RelayRunner's own account runs these, so the workspace has none to connect.
  if (isApiProvider(provider)) return {};
  if (isSandboxProvider(provider))
    return { account: facts.sandboxConnected ? "connected" : "none" };
  if (provider === "github") return {};
  const app = facts.ran || facts.apps?.includes(provider) ? true : facts.apps ? false : null;
  if (!isBillingProvider(provider)) return { app };
  const { connection } = facts;
  const account: AccountState = !connection?.connected
    ? "none"
    : connection.failure === "token_rejected"
      ? "rejected"
      : "connected";
  return { app, account };
}

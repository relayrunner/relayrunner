// How far a workspace has set up each provider: its GitHub App, its account link (for the runner
// clouds whose billing RelayRunner reads) and its place in the Router. The provider pages' status
// chip, the Connection panel and the Providers page cards read it.
import {
  BILLING_PROVIDER_IDS,
  type BillingProviderId,
  isApiProvider,
  isSandboxProvider,
  setupParts,
} from "@relayrunner/providers";
import type { RunnerStep } from "@relayrunner/runner-order";
import { useCallback, useEffect, useState } from "react";
import { type FreeMinutesByProvider, getAllFreeMinutes } from "@/lib/free-minutes";
import { getModalConnection, type ModalConnection } from "@/lib/modal";
import { getProviderApps } from "@/lib/provider-apps";
import { isRejected, listConnections, type ProviderConnection } from "@/lib/provider-connections";
import { getRunnerOrder } from "@/lib/runner-order";

export type ProviderSetup = {
  connections: ProviderConnection[];
  /** Providers that connect through their own sign-in ("Connect with Boat"). */
  signIn: BillingProviderId[];
  /** The provider GitHub Apps the org installed, or null when GitHub can't say. */
  apps: string[] | null;
  /** The workspace's runner order. */
  steps: RunnerStep[];
  freeMinutes: FreeMinutesByProvider;
  /** The workspace's own Modal account; null while `provider-modal` is off or it can't be read. */
  modal: ModalConnection | null;
};

export const isBillingProvider = (provider: string): provider is BillingProviderId =>
  (BILLING_PROVIDER_IDS as readonly string[]).includes(provider);

async function loadSetup(workspaceId: string): Promise<ProviderSetup> {
  const [connections, apps, order, freeMinutes, modal] = await Promise.all([
    listConnections().catch(() => ({ connections: [], signIn: [] })),
    getProviderApps(workspaceId).catch(() => null),
    getRunnerOrder(workspaceId).catch(() => null),
    getAllFreeMinutes().catch((): FreeMinutesByProvider => ({})),
    getModalConnection().catch(() => null),
  ]);
  return {
    connections: connections.connections,
    signIn: connections.signIn ?? [],
    apps,
    steps: order?.order.steps ?? [],
    freeMinutes,
    modal,
  };
}

/**
 * The workspace's provider setup, read after the page loads: undefined until it arrives. `update`
 * swaps in a connection the Connection panel just changed, `updateModal` the Modal account, and
 * `reload` reads everything again (after a disconnect).
 */
export function useProviderSetup(workspaceId: string) {
  const [setup, setSetup] = useState<ProviderSetup | undefined>(undefined);
  // Bumped to read it all again, after a change that touches more than one part.
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let live = true;
    void loadSetup(workspaceId).then((next) => live && setSetup(next));
    return () => {
      live = false;
    };
  }, [workspaceId, reads]);
  const reload = useCallback(() => setReads((n) => n + 1), []);
  const update = useCallback(
    (connection: ProviderConnection) =>
      setSetup(
        (current) =>
          current && {
            ...current,
            connections: current.connections.map((c) =>
              c.provider === connection.provider ? connection : c,
            ),
          },
      ),
    [],
  );
  const updateModal = useCallback(
    (modal: ModalConnection) => setSetup((current) => current && { ...current, modal }),
    [],
  );
  return { setup, update, updateModal, reload };
}

export type SetupStatus = {
  /** The GitHub App: true when installed or jobs already ran there, null when GitHub can't say. */
  app: boolean | null;
  /** The account link, or undefined for a provider with none to make. */
  account: ProviderConnection | undefined;
  /** A sandbox provider's account (Modal's token), or undefined for every other provider. */
  sandbox: { connected: boolean } | undefined;
  /** The provider stopped accepting the account link's token, so it needs reconnecting. */
  rejected: boolean;
  /** Its steps in the runner order, 1-based, with the step itself. */
  steps: { position: number; step: RunnerStep }[];
  done: number;
  total: number;
};

/** Where a provider's setup stands. `ran`: jobs already ran on it, so its app must be there. */
export function setupStatus(setup: ProviderSetup, provider: string, ran: boolean): SetupStatus {
  const account = isBillingProvider(provider)
    ? setup.connections.find((c) => c.provider === provider)
    : undefined;
  const sandbox =
    isSandboxProvider(provider) && !isApiProvider(provider)
      ? { connected: setup.modal?.connected ?? false }
      : undefined;
  // The same rules the agents' setup status uses (@relayrunner/providers setupParts).
  const parts = setupParts(provider, {
    apps: setup.apps,
    ran,
    connection: account,
    sandboxConnected: sandbox?.connected,
  });
  const rejected = !!account && isRejected(account);
  const steps = setup.steps.flatMap((step, i) =>
    step.key === provider ? [{ position: i + 1, step }] : [],
  );
  const done = [
    ...(parts.app !== undefined ? [parts.app === true] : []),
    // An account the connections list didn't load isn't counted either way.
    ...(account || sandbox ? [parts.account !== "none" && !rejected] : []),
    steps.length > 0,
  ];
  return {
    app: parts.app === undefined ? true : parts.app,
    account,
    sandbox,
    rejected,
    steps,
    done: done.filter(Boolean).length,
    total: done.length,
  };
}

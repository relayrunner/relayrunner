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
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getModalConnection, type ModalConnection } from "@/lib/modal";
import { installedAppsQuery, useProviderApps } from "@/lib/provider-apps";
import { isRejected, listConnections, type ProviderConnection } from "@/lib/provider-connections";
import { loadPage, queryClient } from "@/lib/query";
import { balanceQuery } from "@/lib/usage-methods";
import { getRunnerOrder } from "@/lib/runner-order";

export type ProviderSetup = {
  connections: ProviderConnection[];
  /** Providers that connect through their own sign-in ("Connect with Boat"). */
  signIn: BillingProviderId[];
  /** The provider GitHub Apps the org installed, or null when GitHub can't say. */
  apps: string[] | null;
  /** The workspace's runner order. */
  steps: RunnerStep[];
  /** The workspace's own Modal account; null while `provider-modal` is off or it can't be read. */
  modal: ModalConnection | null;
};

export const isBillingProvider = (provider: string): provider is BillingProviderId =>
  (BILLING_PROVIDER_IDS as readonly string[]).includes(provider);

// Long enough for the page to show what its loader just read without asking again. Any later visit
// checks again behind what it shows: a provider is often set up in another tab.
export const SETUP_FRESH_MS = 5_000;

/** Only the setup chips and the provider detail page need connections and the order. */
const setupQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["provider-setup", workspaceId],
    queryFn: async (): Promise<Omit<ProviderSetup, "apps" | "modal">> => {
      const [connections, order] = await Promise.all([
        listConnections().catch(() => ({ connections: [], signIn: [] })),
        getRunnerOrder(workspaceId).catch(() => null),
      ]);
      return {
        connections: connections.connections,
        signIn: connections.signIn ?? [],
        steps: order?.order.steps ?? [],
      };
    },
    staleTime: SETUP_FRESH_MS,
  });

const modalQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["provider-setup", workspaceId, "modal"],
    queryFn: () => getModalConnection().catch(() => null),
    staleTime: SETUP_FRESH_MS,
  });

/** For a route's loader: the setup, so the page opens with it in place. */
export function loadProviderSetup(workspaceId: string, modal: boolean) {
  return Promise.all([
    loadPage(setupQuery(workspaceId)),
    modal && loadPage(modalQuery(workspaceId)),
  ]);
}

/** Start the list's independent reads alongside the chart, including GitHub on each visit. */
export function prefetchProviderList(
  workspaceId: string,
  methods: boolean,
  modal: boolean,
  manager = false,
) {
  void queryClient.prefetchQuery(installedAppsQuery(workspaceId));
  if (!methods) void queryClient.prefetchQuery(setupQuery(workspaceId));
  if (modal) void queryClient.prefetchQuery(modalQuery(workspaceId));
  if (methods && manager) void queryClient.prefetchQuery(balanceQuery);
}

/** The same for the installed apps, on a page that shows them (useProviderSetup's `apps`). */
export const loadSetupApps = (workspaceId: string) =>
  loadPage({ ...installedAppsQuery(workspaceId), staleTime: SETUP_FRESH_MS });

/**
 * The workspace's provider setup: undefined until it arrives. With `apps` false it doesn't ask
 * GitHub for the installed apps (`apps` is null), for a provider jobs already ran on. `update`
 * swaps in a connection the Connection panel just changed, `updateModal` the Modal account, and
 * `reload` reads everything again (after a disconnect).
 */
export function useProviderSetup(
  workspaceId: string,
  {
    apps: readApps = true,
    modal: readModal,
    details = true,
  }: {
    apps?: boolean;
    modal: boolean;
    details?: boolean;
  },
) {
  const { data } = useQuery({ ...setupQuery(workspaceId), enabled: details });
  const { data: account } = useQuery({ ...modalQuery(workspaceId), enabled: readModal });
  const modal = readModal ? account : null;
  const installed = useProviderApps(workspaceId, { enabled: readApps, staleTime: SETUP_FRESH_MS });
  const apps = readApps ? installed : null;
  const setup = useMemo<ProviderSetup | undefined>(
    () =>
      details && data && apps !== undefined && modal !== undefined
        ? { ...data, apps, modal }
        : undefined,
    [details, data, apps, modal],
  );
  const { queryKey } = setupQuery(workspaceId);
  return {
    setup,
    apps,
    modal,
    update: (connection: ProviderConnection) =>
      queryClient.setQueryData(
        queryKey,
        (current) =>
          current && {
            ...current,
            connections: current.connections.map((c) =>
              c.provider === connection.provider ? connection : c,
            ),
          },
      ),
    updateModal: (modal: ModalConnection) =>
      queryClient.setQueryData(modalQuery(workspaceId).queryKey, modal),
    // The apps and Modal keys start with this one too.
    reload: () => void queryClient.invalidateQueries({ queryKey }),
  };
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

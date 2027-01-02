// The Router can read every panel by workspace and order name, before the runner order arrives.
// Start these on entry only. Hovering a link shouldn't ask GitHub for runners and installed apps.
import { queryOptions } from "@tanstack/react-query";
import { getActionsUsage } from "./actions-usage";
import { getAutoJobs } from "./auto-jobs";
import { readSpend } from "./balance";
import { jobEstimatesQuery } from "./job-estimates";
import { machinesQuery } from "./machines";
import { getProviderApps } from "./provider-apps";
import { stepConnectionsQuery } from "./provider-connections";
import { getProviderHealth } from "./provider-health";
import { getProviderSpend } from "./provider-spend";
import { publicReposQuery } from "./public-repos";
import { queryClient } from "./query";
import { getRouterSetup } from "./router-setup";
import type { OrderTarget } from "./runner-order";
import { balanceQuery } from "./usage-methods";

// Read fresh on each visit. A fast response may arrive before the editor mounts.
function panel<T>(name: string, workspaceId: string, read: (workspaceId: string) => Promise<T>) {
  return queryOptions({
    queryKey: [name, workspaceId],
    queryFn: () => read(workspaceId).catch(() => null),
    refetchOnMount: false,
  });
}

export const routerQueries = (id: string) => ({
  setup: panel("router-setup", id, getRouterSetup),
  apps: panel("router-apps", id, getProviderApps),
  health: panel("provider-health", id, getProviderHealth),
  auto: panel("auto-jobs", id, getAutoJobs),
  usage: panel("actions-usage", id, getActionsUsage),
  spend: panel("provider-spend", id, getProviderSpend),
  paid: panel("balance-spend", id, () => readSpend()),
});

export function prefetchRouter(id: string, pick: OrderTarget, canReadBalance: boolean) {
  const queries = routerQueries(id);
  void queryClient.prefetchQuery(queries.setup);
  void queryClient.prefetchQuery(queries.apps);
  void queryClient.prefetchQuery({ ...machinesQuery, staleTime: 0 });
  void queryClient.prefetchQuery(queries.usage);
  void queryClient.prefetchQuery(queries.spend);
  void queryClient.prefetchQuery(queries.health);
  void queryClient.prefetchQuery(queries.auto);
  void queryClient.prefetchQuery(stepConnectionsQuery);
  void queryClient.prefetchQuery({ ...jobEstimatesQuery(id, pick), staleTime: 0 });
  void queryClient.prefetchQuery(publicReposQuery(id));
  if (canReadBalance) {
    void queryClient.prefetchQuery(balanceQuery);
    void queryClient.prefetchQuery(queries.paid);
  }
}

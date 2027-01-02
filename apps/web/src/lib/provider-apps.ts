import type { HostedProviderId } from "@relayrunner/providers";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryClient } from "@/lib/query";

/**
 * The hosted providers whose GitHub App the workspace's org has installed, or null when that
 * can't be told (a personal account, or GitHub didn't answer).
 */
export function getProviderApps(workspaceId: string) {
  // The provider table can show installed apps while setup still waits for other reads.
  // Share only the in-flight request so a poll or reload always checks GitHub again.
  return queryClient.fetchQuery({
    queryKey: ["provider-apps", workspaceId],
    gcTime: 0,
    queryFn: async () => {
      const { installed } = await api<{ installed: HostedProviderId[] | null }>(
        `/workspaces/${encodeURIComponent(workspaceId)}/provider-apps`,
      );
      return installed;
    },
  });
}

/** Keep the setup, table and prefetch on the same installed-apps read. */
export const installedAppsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["provider-setup", workspaceId, "apps"],
    queryFn: () => getProviderApps(workspaceId).catch(() => null),
  });

export function useProviderApps(
  workspaceId: string,
  options: { enabled?: boolean; staleTime?: number } = {},
) {
  return useQuery({ ...installedAppsQuery(workspaceId), ...options }).data;
}

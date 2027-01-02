import { queryOptions } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type ServiceState = "operational" | "degraded" | "downtime" | "maintenance";

/** An upstream service the status page follows, such as GitHub Actions, while it has trouble. */
export type UpstreamStatus = { name: string; state: "degraded" | "downtime" };

export type ServiceStatus = { state: ServiceState; incident?: string; upstream?: UpstreamStatus };

/** How often an open dashboard asks again. The API caches Better Stack's answer for a minute. */
const REFRESH_MS = 120_000;

export const serviceStatusQuery = queryOptions({
  queryKey: ["service-status"],
  queryFn: () =>
    api<{ state: ServiceState | null; incident: string | null; upstream?: UpstreamStatus[] }>(
      "/status",
    ),
  refetchInterval: REFRESH_MS,
  staleTime: REFRESH_MS / 2,
});

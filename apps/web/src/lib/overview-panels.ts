import { queryOptions } from "@tanstack/react-query";
import { DAY_MS } from "./job-times";
import { getLiveJobs } from "./live-jobs";
import { getUnroutable } from "./unroutable-report";

export const LIVE_REFRESH_MS = 60_000;

// The Runners page answers no jobs on failure. Overview has to say it couldn't tell.
export const runningNowQuery = queryOptions({
  queryKey: ["overview-live-jobs"],
  queryFn: getLiveJobs,
  staleTime: LIVE_REFRESH_MS / 2,
  retryOnMount: false,
});

export const unroutableQuery = (workspaceId: string, enabled = true) =>
  queryOptions({
    enabled,
    queryKey: ["unroutable", workspaceId, "24h"],
    queryFn: () => {
      const now = Date.now();
      return getUnroutable(workspaceId, now - DAY_MS, now);
    },
    // The route starts a fresh read on entry, even if this panel mounts after it finishes.
    refetchOnMount: false,
    retryOnMount: false,
  });

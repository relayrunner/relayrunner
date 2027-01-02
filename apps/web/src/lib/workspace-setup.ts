import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryClient } from "@/lib/query";
import { readFlag, setStoredFlag, useStoredFlag } from "@/lib/stored-flag";

/** GET /api/workspaces/current/setup: whether the workspace has a runner and has routed a job. */
export type WorkspaceSetup = { runners: boolean; routed: boolean };

/** A setup step the sidebar marks on its page until it's done. */
export type SetupStep = keyof WorkspaceSetup;

// Read again every minute until both steps are done, so the sidebar's cue goes once the first
// runner connects or the first job routes, wherever the user is. After that it never asks again.
const POLL_MS = 60_000;

const workspaceSetupQuery = queryOptions({
  queryKey: ["workspace-setup"],
  queryFn: () => api<WorkspaceSetup>("/workspaces/current/setup"),
  staleTime: POLL_MS,
  refetchInterval: (query) =>
    query.state.data?.runners && query.state.data.routed ? false : POLL_MS,
});

/** Start the sidebar read with the page's own requests, unless both cues are hidden. */
export function prefetchWorkspaceSetup(workspaceId: string) {
  if (!readFlag(hiddenKey(workspaceId, "runners")) || !readFlag(hiddenKey(workspaceId, "routed")))
    void queryClient.prefetchQuery(workspaceSetupQuery);
}

/** Whether `step` is still to do. False until the status loads, when it can't be read, or once hidden. */
export function useAwaitingSetup(workspaceId: string, step: SetupStep | undefined) {
  const hidden = useSetupHidden(workspaceId, step);
  const { data } = useQuery({ ...workspaceSetupQuery, enabled: step !== undefined && !hidden });
  return step !== undefined && !hidden && data !== undefined && !data[step];
}

// A step the user chose to skip, such as a computer of their own when their jobs run in the cloud:
// its sidebar cue and its page's setup cards stay hidden, per workspace and browser.
const hiddenKey = (workspaceId: string, step: SetupStep) =>
  `relayrunner:setup-hidden:${step}:${workspaceId}`;

export function hideSetup(workspaceId: string, step: SetupStep) {
  setStoredFlag(hiddenKey(workspaceId, step), true);
}

export function useSetupHidden(workspaceId: string, step: SetupStep | undefined) {
  return useStoredFlag(step && hiddenKey(workspaceId, step));
}

import { api } from "@/lib/api";
import type {
  RouterSetup,
  RunnerGroupBlock,
  RunnerGroupCheck,
  SetupJob,
  SetupWorkflow,
} from "@relayrunner/api-types";
export type { RouterSetup, RunnerGroupBlock, RunnerGroupCheck, SetupJob, SetupWorkflow };

export function getRouterSetup(workspaceId: string) {
  return api<RouterSetup>(`/workspaces/${encodeURIComponent(workspaceId)}/router-setup`);
}

/** Null for a personal account, or when GitHub couldn't be read. */
export async function getRunnerGroupCheck(workspaceId: string) {
  const { check } = await api<{ check: RunnerGroupCheck | null }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/runner-group-check`,
  );
  return check;
}

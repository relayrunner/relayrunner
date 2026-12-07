import type { RunnerKey } from "@relayrunner/runner-order";
import { api } from "@/lib/api";
import type {
  LabelUse,
  RouterSetup,
  RunnerGroupBlock,
  RunnerGroupCheck,
  SetupJob,
  SetupRepo,
  SetupWorkflow,
} from "@relayrunner/api-types";
export type {
  LabelUse,
  RouterSetup,
  RunnerGroupBlock,
  RunnerGroupCheck,
  SetupJob,
  SetupRepo,
  SetupWorkflow,
};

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

/**
 * Saves sizes and runners to try first for jobs that don't route yet, for their first run. Answers
 * the jobs it saved.
 */
export async function planSizes(
  workspaceId: string,
  repositoryId: number,
  jobs: { workflow: string; job: string; size: number | null; first: RunnerKey | null }[],
) {
  const { planned } = await api<{ planned: typeof jobs }>(
    `/workspaces/${encodeURIComponent(workspaceId)}/planned-sizes`,
    { method: "PUT", body: JSON.stringify({ repositoryId, jobs }) },
  );
  return planned;
}

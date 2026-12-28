import type { LongWait } from "@relayrunner/api-types";
import type { HostedProviderId } from "@relayrunner/providers";
import { api } from "@/lib/api";

/** A hosted provider runner type the Router skips because its last jobs didn't start. */
export type UnhealthyRunner = {
  key: HostedProviderId;
  label: string;
  // How many jobs in a row didn't start when it tripped.
  misses: number;
  // When the Router next lets one job through to try it.
  retryAt: number;
};

const path = (workspaceId: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/provider-health`;

/**
 * Whether the Router skips runner types that stop picking up jobs, the ones it skips now, and how
 * many jobs waited long on each provider lately.
 */
export type ProviderHealth = {
  enabled: boolean;
  unhealthy: UnhealthyRunner[];
  waits: LongWait[];
};

export function getProviderHealth(workspaceId: string) {
  return api<ProviderHealth>(path(workspaceId));
}

/** Turns skipping on or off for the workspace. Owners and admins only. */
export async function setSkipUnhealthy(workspaceId: string, enabled: boolean) {
  await api(path(workspaceId), { method: "PUT", body: JSON.stringify({ enabled }) });
}

/** "Try again now": the Router sends jobs to the runner type again. */
export async function clearUnhealthyRunner(workspaceId: string, runner: UnhealthyRunner) {
  await api(`${path(workspaceId)}/${runner.key}/${encodeURIComponent(runner.label)}`, {
    method: "DELETE",
  });
}

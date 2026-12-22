import { api } from "./api";

/**
 * Says the org's GitHub enterprise is on a trial, or no longer is: a trial includes fewer minutes,
 * and GitHub's API doesn't say. Owners and admins only.
 */
export async function setEnterpriseTrial(workspaceId: string, enabled: boolean) {
  await api(`/workspaces/${encodeURIComponent(workspaceId)}/enterprise-trial`, {
    method: "PUT",
    body: JSON.stringify({ enabled }),
  });
}

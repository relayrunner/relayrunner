import { api } from "./api";

// What a workspace says about its GitHub account's included minutes, which GitHub's API doesn't
// give (PUT /api/workspaces/:id/…). Owners and admins only.

const put = (workspaceId: string, setting: string, body: unknown) =>
  api(`/workspaces/${encodeURIComponent(workspaceId)}/${setting}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });

/** Sets the account's included minutes a month. Null goes back to the plan's usual number. */
export const setIncludedMinutes = (workspaceId: string, minutes: number | null) =>
  put(workspaceId, "included-minutes", { minutes });

/** Says the org's GitHub enterprise is on a trial, which includes fewer minutes, or no longer is. */
export const setEnterpriseTrial = (workspaceId: string, enabled: boolean) =>
  put(workspaceId, "enterprise-trial", { enabled });

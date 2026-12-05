import { api } from "@/lib/api";

const path = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/ai`;

/** When the workspace turned off AI (null while it's on, the default), and whether it has answers saved. */
export async function getWorkspaceAi(workspaceId: string) {
  return api<{ offAt: string | null; saved: boolean }>(path(workspaceId));
}

/** Turns AI on or off for the workspace. Owners and admins only. Saved answers stay. */
export async function setWorkspaceAi(workspaceId: string, enabled: boolean) {
  await api(path(workspaceId), { method: "PUT", body: JSON.stringify({ enabled }) });
}

/** Deletes the answers AI saved for the workspace. Owners and admins only. */
export async function deleteAiAnswers(workspaceId: string) {
  await api(`${path(workspaceId)}/answers`, { method: "DELETE" });
}

import { api } from "@/lib/api";

/** An MCP client the signed-in user connected to the active workspace (GET /api/agents). */
export type ConnectedAgent = {
  id: string;
  clientName: string | null;
  clientUri: string | null;
  connectedAt: string;
  // Whether it may change settings in this workspace (Allow changes).
  canWrite: boolean;
  // Whether each change asks the person in the chat first (Ask before each change).
  askFirst: boolean;
  // A trusted agent platform (POST /agents/platforms): the issuer its agents' grants are signed by,
  // and the id they send as aud_tenant when that issuer is trusted more than once.
  platform: { id: string; issuer: string } | null;
};

export function listAgents() {
  // mcpUrl: the MCP server agents connect to (apps/agents).
  return api<{ mcpUrl: string; agents: ConnectedAgent[] }>("/agents");
}

/**
 * Allow changes (`enabled`): lets the agent change routing settings in the active workspace, or
 * stops it. Ask before each change (`askFirst`): whether it asks you in the chat first.
 */
export function setAgentChanges(id: string, changes: { enabled?: boolean; askFirst?: boolean }) {
  return api<{ canWrite: boolean; askFirst: boolean }>(
    `/agents/${encodeURIComponent(id)}/changes`,
    {
      method: "PUT",
      body: JSON.stringify(changes),
    },
  );
}

/** Trusts an agent platform: its agents sign in without a person and act as you, here. */
export function trustAgentPlatform(body: { issuer: string; name?: string; agentIds?: string[] }) {
  return api<{ id: string; issuer: string }>("/agents/platforms", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function disconnectAgent(id: string) {
  return api<{ ok: true }>(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Agent sign-in: the workspaces the person picked for the agent, before consent. */
export function grantAgentWorkspaces(workspaceIds: string[]) {
  return api<{ id: string }>("/agents/grants", {
    method: "POST",
    body: JSON.stringify({ workspaceIds }),
  });
}

/** Agent sign-in with a device code (/device): the workspaces it may read, then approve the code. */
export function approveAgentDevice(body: { userCode: string; workspaceIds: string[] }) {
  return api<{ ok: true }>("/agents/device/approve", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Agent sign-in: the workspaces just picked, for the consent page to name. */
export function pendingAgentWorkspaces() {
  return api<{ workspaces: { id: string; name: string }[] }>("/agents/grants/pending");
}

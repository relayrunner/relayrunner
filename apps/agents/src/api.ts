import { parseError } from "@relayrunner/errors";
import type { Env } from "./env.ts";

export type Api = <T>(
  path: string,
  query?: Record<string, string | number | undefined>,
) => Promise<T>;

/**
 * Api for one workspace: which of the token's workspaces the request reads. A body is sent as JSON,
 * by POST unless `method` says PUT. A DELETE has no body.
 */
export type WorkspaceApi = <T>(
  path: string,
  options?: {
    query?: Record<string, string | number | undefined>;
    workspaceId?: string;
    body?: unknown;
    method?: "POST" | "PUT" | "DELETE";
  },
) => Promise<T>;

// apps/api/src/auth/agent-auth.ts: AGENT_WORKSPACE_HEADER.
const WORKSPACE_HEADER = "x-relayrunner-workspace";

/**
 * Calls relayrunner-api over the service binding as the agent, with its own access token, about
 * `workspaceId` when given: a GET, or a POST when there's a body, unless `method` says otherwise. The host is a placeholder: the
 * binding ignores it.
 */
export function apiClient(env: Env, token: string): WorkspaceApi {
  return async (path, { query = {}, workspaceId, body, method } = {}) => {
    const url = new URL(`/api${path}`, "https://relayrunner-api");
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (workspaceId) headers[WORKSPACE_HEADER] = workspaceId;
    const verb = method ?? (body === undefined ? undefined : "POST");
    const response = await env.API.fetch(url, {
      ...(verb && { method: verb }),
      ...(body === undefined
        ? { headers }
        : {
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    if (!response.ok) {
      // The token stopped working since loadMe remembered it: ask again on the next request, so
      // the client is sent to sign in.
      if (response.status === 401) await forgetMe(token);
      throw parseError(await response.json().catch(() => null), response.status);
    }
    return response.json();
  };
}

/**
 * GET /api/me for an agent token, the parts this Worker uses: its grant and the workspaces it may
 * read, with whether it may change settings in each.
 */
export interface Me {
  user: { id: string };
  agent: { grantId: string; workspaces: Workspace[] };
}

export interface Workspace {
  id: string;
  name: string;
  canWrite: boolean;
}

/** How long this isolate remembers whose token it is before asking the API again. */
export const ME_TTL_MS = 60_000;
// Room for every agent a busy isolate hears from within a minute; the oldest go first.
const MAX_REMEMBERED = 500;
// Keyed by the token's hash, so no token outlives its request here.
const remembered = new Map<string, { me: Me; until: number }>();

async function tokenKey(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

// When the token's JWT says it expires, in ms: never, when it can't be read. Only to stop
// remembering it sooner: the API is what checks the token.
function tokenExpiry(token: string) {
  try {
    const payload = token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
    const { exp } = JSON.parse(atob(payload)) as { exp?: unknown };
    return typeof exp === "number" ? exp * 1000 : Infinity;
  } catch {
    return Infinity;
  }
}

/**
 * GET /api/me for `token`, remembered per isolate for ME_TTL_MS, and never past the token's own
 * expiry. An agent sends several MCP requests in a row (the handshake, the lists, then each tool
 * call), and this was a round trip to the API and its database before every one. A refused token
 * is never remembered. Whatever a tool then asks the API is still checked there against the live
 * grant, so a removed workspace or a revoked permission is refused at once. What can lag by up to
 * ME_TTL_MS is this Worker's own idea of the workspaces' names, and a disconnected agent can still
 * list the tools that long. `fresh` asks again regardless, which list_workspaces does: it's what
 * an agent calls after the person changes something. forgetMe drops a token the API has since
 * refused.
 */
export async function loadMe(
  api: WorkspaceApi,
  token: string,
  { now = Date.now(), fresh = false } = {},
): Promise<Me> {
  const key = await tokenKey(token);
  const hit = fresh ? undefined : remembered.get(key);
  if (hit && now < hit.until) return hit.me;
  remembered.delete(key);
  const { user, agent } = await api<Me>("/me");
  // Only what this Worker reads: the API's answer also has the person's profile.
  const me = {
    user: { id: user.id },
    agent: { grantId: agent.grantId, workspaces: agent.workspaces },
  };
  remembered.set(key, { me, until: Math.min(now + ME_TTL_MS, tokenExpiry(token)) });
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
  return me;
}

export async function forgetMe(token: string) {
  remembered.delete(await tokenKey(token));
}

/** For tests: forget every token. */
export function resetRememberedMe() {
  remembered.clear();
}

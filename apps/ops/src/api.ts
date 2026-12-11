import { parseError } from "@relayrunner/errors";
import type { Env } from "./env.ts";

export type OpsApi = <T>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  body?: unknown,
) => Promise<T>;

/**
 * Calls relayrunner-api's /api/ops routes (GET, or POST with a JSON body) over the service binding with the operator's access token,
 * which the API checks along with the operator role. The host is a placeholder: the binding ignores
 * it.
 */
export function opsApi(env: Env, token: string): OpsApi {
  return async (path, query = {}, body) => {
    const url = new URL(`/api/ops${path}`, "https://relayrunner-api");
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const authorization = `Bearer ${token}`;
    const response = await env.API.fetch(
      url,
      body === undefined
        ? { headers: { authorization } }
        : {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    if (!response.ok) throw parseError(await response.json().catch(() => null), response.status);
    return response.json();
  };
}

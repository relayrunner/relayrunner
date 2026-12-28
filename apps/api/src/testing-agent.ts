import { expect } from "vitest";
import { app } from "./app.ts";
import { AGENT_CONSENT_PAGE, AGENT_WORKSPACE_PAGE } from "./auth/agent-auth.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";

/**
 * What an MCP client and the dashboard do together to sign an agent in (auth/agent-auth.ts), for
 * tests: `env()` is read on each call, so a file can set its env in beforeAll.
 */
export function agentFlows(env: () => Env) {
  const REDIRECT_URI = "https://agent.example.com/callback";

  function base64url(bytes: ArrayBuffer | Uint8Array) {
    return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString(
      "base64url",
    );
  }

  function post(path: string, body: unknown, cookie?: string) {
    return app.request(
      `/api${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: env().BETTER_AUTH_URL,
          ...(cookie && { cookie }),
        },
        body: JSON.stringify(body),
      },
      env(),
    );
  }

  // An OAuth endpoint's form-encoded POST, as clients send it.
  function postForm(path: string, params: Record<string, string>) {
    return app.request(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params),
      },
      env(),
    );
  }

  // The session's active workspace, which the picker checks by default.
  async function activeWorkspace(cookie: string) {
    const current = await testing.call(env(), "/workspaces/current", cookie);
    return ((await current.json()) as { workspace: { id: string } }).workspace.id;
  }

  // The signed query Better Auth hands each sign-in page, from the page URL it redirects to.
  function oauthQuery(url: string) {
    return new URL(url, env().BETTER_AUTH_URL).search.slice(1);
  }

  // What an MCP client and the dashboard do together: register, authorize, pick the workspaces on
  // /agents/workspace (the active one unless given), approve on /agents/consent, then trade the code
  // for tokens.
  async function signInAgent(
    cookie: string,
    {
      workspaceIds,
      scope = "workspace:read offline_access",
      resource = env().AGENTS_MCP_URL,
      redirectUri = REDIRECT_URI,
    }: { workspaceIds?: string[]; scope?: string; resource?: string; redirectUri?: string } = {},
  ) {
    const registered = await post("/auth/oauth2/register", {
      client_name: "Test agent",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(registered.status, await registered.clone().text()).toBe(201);
    const { client_id } = (await registered.json()) as { client_id: string };

    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirectUri,
      scope,
      state: "state-1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
    });
    const authorized = await app.request(
      `/api/auth/oauth2/authorize?${authorize}`,
      { headers: { cookie } },
      env(),
    );
    expect(authorized.status, await authorized.clone().text()).toBe(302);
    const workspacePage = authorized.headers.get("location")!;
    expect(new URL(workspacePage, env().BETTER_AUTH_URL).pathname).toBe(AGENT_WORKSPACE_PAGE);

    // Continuing before picking sends the browser back to the picker.
    const early = await post(
      "/auth/oauth2/continue",
      { postLogin: true, oauth_query: oauthQuery(workspacePage) },
      cookie,
    );
    expect(
      new URL(((await early.json()) as { url: string }).url, env().BETTER_AUTH_URL).pathname,
    ).toBe(AGENT_WORKSPACE_PAGE);
    const granted = await testing.call(env(), "/agents/grants", cookie, {
      workspaceIds: workspaceIds ?? [await activeWorkspace(cookie)],
    });
    expect(granted.status, await granted.clone().text()).toBe(201);

    const continued = await post(
      "/auth/oauth2/continue",
      { postLogin: true, oauth_query: oauthQuery(workspacePage) },
      cookie,
    );
    expect(continued.status, await continued.clone().text()).toBe(200);
    const consentPage = ((await continued.json()) as { url: string }).url;
    expect(new URL(consentPage, env().BETTER_AUTH_URL).pathname).toBe(AGENT_CONSENT_PAGE);

    const consented = await post(
      "/auth/oauth2/consent",
      { accept: true, oauth_query: oauthQuery(consentPage) },
      cookie,
    );
    expect(consented.status, await consented.clone().text()).toBe(200);
    const callback = new URL(((await consented.json()) as { url: string }).url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    const code = callback.searchParams.get("code")!;

    const tokens = await postForm("/api/auth/oauth2/token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id,
      code_verifier: verifier,
      resource,
    });
    expect(tokens.status, await tokens.clone().text()).toBe(200);
    const body = (await tokens.json()) as { access_token: string; refresh_token: string };
    return { ...body, client_id };
  }

  return { post, postForm, activeWorkspace, signInAgent };
}

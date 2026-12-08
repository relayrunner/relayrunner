import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { agentIssuer } from "./agent-auth.ts";
import { app } from "../app.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { agentFlows } from "../testing-agent.ts";
import { wellKnown } from "./well-known.ts";
import { JWT_BEARER_GRANT, WAG_PROFILE } from "./workload-grant.ts";

let env: Env;
let platforms = 0;

beforeAll(async () => {
  env = await testing.createTestEnv({ env: { FLAGS_ALL_ON: "on" } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * An agent platform: an issuer with its own key, serving its OpenID configuration and keys the way
 * Claude Managed Agents does, and signing grants for its agents.
 */
async function platform() {
  platforms += 1;
  const issuer = `https://identity.example.com/issuers/iss_${platforms}`;
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "ES256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
    }
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    return realFetch(input, init);
  });

  function grant(claims: JWTPayload = {}, { typ = "oauth-wag+jwt", key = privateKey } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      sub: `${issuer}/agent/${claims.agent_id ?? "agent_1"}`,
      aud: [agentIssuer(env)],
      iat: now,
      exp: now + 45,
      jti: crypto.randomUUID(),
      agent_id: "agent_1",
      nickname: "Ticket triage",
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", typ, kid: "key-1" })
      .sign(key);
  }
  return { issuer, grant };
}

const { postForm } = agentFlows(() => env);

function token(assertion: string, resource = env.AGENTS_MCP_URL) {
  return postForm("/api/auth/oauth2/token", { grant_type: JWT_BEARER_GRANT, assertion, resource });
}

function asAgent(path: string, accessToken: string, init: RequestInit = {}) {
  return app.request(
    `/api${path}`,
    { ...init, headers: { authorization: `Bearer ${accessToken}`, ...init.headers } },
    env,
  );
}

async function workspace(slug: string) {
  const { user, cookie } = await testing.signIn(env);
  const { workspace, cookie: jar } = await testing.createWorkspace(env, cookie, slug, slug);
  return { user, workspace, jar };
}

function trust(jar: string, body: { issuer: string; name?: string; agentIds?: string[] }) {
  return testing.call(env, "/agents/platforms", jar, body);
}

type Listed = {
  agents: {
    id: string;
    clientName: string;
    canWrite: boolean;
    platform: { id: string; issuer: string } | null;
  }[];
};

describe("workload authorization grants", () => {
  test("discovery metadata advertises the grant", async () => {
    const response = await wellKnown(
      new Request(`${env.BETTER_AUTH_URL}/.well-known/oauth-authorization-server/api/auth`),
      env,
    );
    const metadata = (await response!.json()) as {
      grant_types_supported: string[];
      authorization_grant_profiles_supported: string[];
    };
    expect(metadata.grant_types_supported).toContain(JWT_BEARER_GRANT);
    expect(metadata.authorization_grant_profiles_supported).toEqual([WAG_PROFILE]);
  });

  test("a trusted platform's agent reads the workspace as the admin who added it", async () => {
    const { user, workspace: ws, jar } = await workspace("wag-read");
    const { issuer, grant } = await platform();

    // Nobody trusts it yet.
    const untrusted = await token(await grant());
    expect(untrusted.status).toBe(400);
    expect(await untrusted.json()).toMatchObject({ error: "invalid_grant" });

    const added = await trust(jar, { issuer, name: "Managed agents" });
    expect(added.status).toBe(201);
    const listed = (await (await testing.call(env, "/agents", jar)).json()) as Listed;
    expect(listed.agents).toEqual([
      expect.objectContaining({
        clientName: "Managed agents",
        canWrite: false,
        platform: { id: expect.any(String), issuer },
      }),
    ]);

    const response = await token(await grant());
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.refresh_token).toBeUndefined();
    expect(body.expires_in).toBeLessThanOrEqual(300);

    const me = await asAgent("/me", body.access_token as string);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { id: user.id },
      agent: { workspaces: [{ id: ws.id, canWrite: false }] },
    });
    // Reads only; writes wait for Allow changes.
    const write = await asAgent(`/workspaces/${ws.id}/ai`, body.access_token as string, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(await write.json()).toMatchObject({ error: { code: "AGENT_CHANGES_OFF" } });
  });

  test("refuses replays, forgeries, the wrong type, audience or resource", async () => {
    const { jar } = await workspace("wag-refuse");
    const { issuer, grant } = await platform();
    expect((await trust(jar, { issuer })).status).toBe(201);

    const once = await grant();
    expect((await token(once)).status).toBe(200);
    expect((await token(once)).status).toBe(400);

    const { privateKey: stranger } = await generateKeyPair("ES256");
    for (const assertion of [
      await grant({}, { key: stranger }),
      await grant({}, { typ: "JWT" }),
      await grant({ aud: "https://another.example.com" }),
      await grant({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    ]) {
      const refused = await token(assertion);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
    }
    const ops = await token(await grant(), "https://agents.example.com/ops");
    expect(await ops.json()).toMatchObject({ error: "invalid_target" });
  });

  test("agent IDs limit which agents get in", async () => {
    const { jar } = await workspace("wag-agents");
    const { issuer, grant } = await platform();
    expect((await trust(jar, { issuer, agentIds: ["agent_ok"] })).status).toBe(201);
    expect((await token(await grant({ agent_id: "agent_ok" }))).status).toBe(200);
    expect((await token(await grant({ agent_id: "agent_other" }))).status).toBe(400);
  });

  test("changes follow Allow changes and show the agent's name in Activity", async () => {
    const { workspace: ws, jar } = await workspace("wag-changes");
    const { issuer, grant } = await platform();
    expect((await trust(jar, { issuer, name: "Managed agents" })).status).toBe(201);
    const listed = (await (await testing.call(env, "/agents", jar)).json()) as Listed;
    const agentId = listed.agents[0].id;
    expect(
      (await testing.call(env, `/agents/${agentId}/changes`, jar, { enabled: true }, "PUT")).status,
    ).toBe(200);

    const { access_token } = (await (await token(await grant())).json()) as {
      access_token: string;
    };
    const changed = await asAgent(`/workspaces/${ws.id}/ai`, access_token, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    const activity = (await (await testing.call(env, "/activity?filter=settings", jar)).json()) as {
      items: { type: string; data: Record<string, unknown> }[];
    };
    expect(activity.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "settings.ai",
          data: expect.objectContaining({ via: "agent", agent: "Ticket triage" }),
        }),
        expect.objectContaining({
          type: "settings.agent_platform",
          data: expect.objectContaining({ client: "Managed agents", issuer }),
        }),
      ]),
    );

    // Disconnecting removes the platform: its agents can't sign in again.
    expect((await testing.call(env, `/agents/${agentId}`, jar, undefined, "DELETE")).status).toBe(
      200,
    );
    expect((await token(await grant())).status).toBe(400);
    expect(((await (await testing.call(env, "/agents", jar)).json()) as Listed).agents).toEqual([]);
  });

  test("the same issuer in two workspaces needs aud_tenant", async () => {
    const first = await workspace("wag-tenant-a");
    const second = await workspace("wag-tenant-b");
    const { issuer, grant } = await platform();
    const a = (await (await trust(first.jar, { issuer })).json()) as { id: string };
    expect((await trust(second.jar, { issuer })).status).toBe(201);

    const ambiguous = await token(await grant());
    expect(await ambiguous.json()).toMatchObject({ error: "invalid_grant" });
    const picked = (await (await token(await grant({ aud_tenant: a.id }))).json()) as {
      access_token: string;
    };
    const me = (await (await asAgent("/me", picked.access_token)).json()) as {
      agent: { workspaces: { id: string }[] };
    };
    expect(me.agent.workspaces.map(({ id }) => id)).toEqual([first.workspace.id]);
  });

  test("only owners and admins trust a platform, and only an https issuer", async () => {
    const { workspace: ws, jar } = await workspace("wag-roles");
    expect((await trust(jar, { issuer: "http://identity.example.com" })).status).toBe(400);
    expect((await trust(jar, { issuer: "https://identity.example.com/?x=1" })).status).toBe(400);
    const member = await testing.joinWorkspace(env, ws.id, "member");
    expect((await trust(member.cookie, { issuer: "https://identity.example.com/m" })).status).toBe(
      403,
    );
  });
});

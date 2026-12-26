import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseJsonc } from "../scripts/container-images.ts";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import { RECHECK_AFTER_MS } from "./github/memberships.ts";
import { call, createTestEnv, createWorkspace, signIn, withSetCookies } from "./testing.ts";
import { accessEnv, accessJwt } from "./testing-access.ts";

const post = async (env: Env, jwt?: string) =>
  app.request(
    "/api/staging/sign-in",
    { method: "POST", headers: jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {} },
    env,
  );

async function stagingEnv(org = "Acme") {
  const env = await createTestEnv({ env: { ...accessEnv, STAGING_AGENT_ORG: org } });
  const person = await signIn(env);
  await createWorkspace(env, person.cookie, "acme", "acme");
  return { env, person };
}

const startsSession = (response: Response) =>
  response.headers.getSetCookie().some((cookie) => cookie.includes("session_token"));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("agent sign-in on staging", () => {
  test("a service token gets a session as an admin of the org's workspace", async () => {
    const { env } = await stagingEnv();
    const response = await post(env, await accessJwt());
    expect(response.status).toBe(200);
    expect(startsSession(response)).toBe(true);
    const cookie = withSetCookies("", response);

    const current = await call(env, "/workspaces/current", cookie);
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ workspace: { name: "acme" }, role: "admin" });

    const { user } = (await (await call(env, "/me", cookie)).json()) as {
      user: { id: string; role: string | null };
    };
    expect(user).toMatchObject({ id: "staging-agent", role: null });
    // Not an operator, so the admin data stays closed even with the Access token.
    const admin = await app.request(
      "/api/admin/users",
      { headers: { cookie, "Cf-Access-Jwt-Assertion": await accessJwt() } },
      env,
    );
    expect(admin.status).toBe(403);
  });

  test("signing in again reuses the user, and renews access that ran out", async () => {
    const { env } = await stagingEnv();
    const first = withSetCookies("", await post(env, await accessJwt()));
    await env.DB.prepare(`update "user" set installations_synced_at = ? where id = ?`)
      .bind(Date.now() - RECHECK_AFTER_MS - 1000, "staging-agent")
      .run();
    expect((await call(env, "/workspaces/current", first)).status).toBe(401);

    const again = withSetCookies("", await post(env, await accessJwt()));
    expect((await call(env, "/workspaces/current", again)).status).toBe(200);
    const row = await env.DB.prepare(`select count(*) as n from workspace_member where user_id = ?`)
      .bind("staging-agent")
      .first<{ n: number }>();
    expect(Number(row?.n)).toBe(1);
  });

  test("finds the org's workspace on GitHub after a reset", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const env = await createTestEnv({
      env: {
        ...accessEnv,
        STAGING_AGENT_ORG: "acme",
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: { get: async () => pem },
      },
    });
    const jwt = await accessJwt();
    const accessFetch = globalThis.fetch;
    let installed: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === "/app/installations"
        ? Response.json(installed)
        : accessFetch(input, init);
    });
    expect((await post(env, jwt)).status).toBe(404);

    const install = (id: number, login: string) => ({
      id,
      account: { id, login },
      target_type: "Organization",
      suspended_at: null,
    });
    installed = [install(71, "other"), install(72, "Acme")];
    const cookie = withSetCookies("", await post(env, jwt));
    const current = await call(env, "/workspaces/current", cookie);
    expect(await current.json()).toMatchObject({ workspace: { name: "Acme", installationId: 72 } });
  });

  test("refuses a request Access didn't vouch for, and a person", async () => {
    const { env, person } = await stagingEnv();
    expect((await post(env)).status).toBe(403);
    expect((await post(env, "not.a.jwt")).status).toBe(403);
    const asPerson = await post(env, await accessJwt({ email: "dev@example.com", sub: "u1" }));
    expect(asPerson.status).toBe(403);
    expect(startsSession(asPerson)).toBe(false);
    expect((await call(env, "/staging/sign-in", person.cookie, {})).status).toBe(403);
  });

  test("isn't there without STAGING_AGENT_ORG, or through Better Auth's own routes", async () => {
    const off = await createTestEnv({ env: accessEnv });
    expect((await post(off, await accessJwt())).status).toBe(404);

    const { env } = await stagingEnv();
    const direct = await app.request(
      "/api/auth/staging/sign-in",
      { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await accessJwt() } },
      env,
    );
    expect(direct.status).toBe(404);
    expect(startsSession(direct)).toBe(false);
  });

  test("only the staging env in wrangler.jsonc turns it on", () => {
    const file = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const { env, ...production } = parseJsonc(file) as {
      env: { staging: { vars: Record<string, string> } };
    };
    expect(Object.keys(env)).toEqual(["staging"]);
    expect(env.staging.vars.STAGING_AGENT_ORG).toBeTruthy();
    expect(JSON.stringify(production)).not.toContain("STAGING_AGENT_ORG");
  });
});

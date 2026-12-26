import { describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import type { Env } from "../env.ts";
import { createTestEnv, signIn } from "../testing.ts";
import { overloadedD1, recordPrimaryQueries } from "../testing-d1.ts";
import { createAuth, withBackgroundWork } from "./auth.ts";

// The OAuth provider's check, as an instance starts, that each of its resources has a row.
const resourceChecks = (queries: string[]) =>
  queries.filter((query) => query.includes('"oauth_resource"') && query.includes("where")).length;

// Waits until `env` has an instance that started, and answers with it.
const kept = (env: Env) =>
  vi.waitFor(() => {
    const auth = createAuth(env);
    expect(createAuth(env)).toBe(auth);
    return auth;
  });

// Long enough for an instance to have been kept or turned down.
const settled = async (auth: ReturnType<typeof createAuth>) => {
  await auth.$context;
  await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("the auth instance", () => {
  test("requests share the one that started, so only the first checks the OAuth resources", async () => {
    const base = await createTestEnv();
    const { cookie } = await signIn(base);
    const { d1, queries } = recordPrimaryQueries(base.DB);
    const env = { ...base, DB: d1 };
    const me = () => app.request("/api/me", { headers: { cookie } }, env);

    expect((await me()).status).toBe(200);
    await kept(env);
    const starting = resourceChecks(queries);
    expect(starting).toBeGreaterThan(0);

    expect((await me()).status).toBe(200);
    expect(resourceChecks(queries)).toBe(starting);
  });

  test("requests that arrive before one has started each build their own", async () => {
    const env = await createTestEnv();
    const first = createAuth(env);
    const second = createAuth(env);
    expect(second).not.toBe(first);
    // `kept` builds more while it waits, and on Postgres those can start sooner.
    await Promise.all([settled(first), settled(second)]);
    expect([first, second]).toContain(await kept(env));
  });

  test("one that couldn't check its resources while starting isn't kept", async () => {
    const base = await createTestEnv();
    let overloadEndsAt = Infinity;
    const env = { ...base, DB: overloadedD1(base.DB, () => overloadEndsAt) };
    const troubled = createAuth(env);
    await settled(troubled);

    overloadEndsAt = 0;
    expect(await kept(env)).not.toBe(troubled);
  });

  test("one that started before the resources' table existed isn't kept", async () => {
    const env = await createTestEnv({ before: "20261111023149_agent_oauth.sql" });
    const early = createAuth(env);
    await settled(early);
    expect(createAuth(env)).not.toBe(createAuth(env));
  });

  test("on Postgres, where a request has its own connection, none is kept", async () => {
    const base = await createTestEnv();
    const env = { ...base, APP_DATABASE: "postgres", APP_DB: {} as Hyperdrive };
    await settled(createAuth(env));
    expect(createAuth(env)).not.toBe(createAuth(env));
  });

  test("hosts that share the session cookie get their own instance", async () => {
    const env = await createTestEnv({ env: { SESSION_COOKIE_DOMAIN: "relayrun.workers.dev" } });
    const preview = await vi.waitFor(() => {
      const auth = createAuth(env, "pr-1-app.relayrun.workers.dev");
      expect(createAuth(env, "pr-2-app.relayrun.workers.dev")).toBe(auth);
      return auth;
    });
    const production = await kept(env);

    expect(createAuth(env, "app.relayrunner.dev")).toBe(production);
    expect(production).not.toBe(preview);
    expect(preview.options.advanced?.crossSubDomainCookies?.domain).toBe("relayrun.workers.dev");
    expect(production.options.advanced).toBeUndefined();
  });

  test("a hook's mail goes to the waitUntil of the request it runs in", async () => {
    const env = await createTestEnv();
    await kept(env);

    const one = vi.fn();
    const other = vi.fn();
    await withBackgroundWork(one, () => signIn(env));
    await withBackgroundWork(other, () => signIn(env));
    // The new user's welcome email and Loops contact, each time.
    expect(one).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(2);

    // With no request to outlive, the hook waits for them itself.
    await signIn(env);
    expect(one).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(2);
  });
});

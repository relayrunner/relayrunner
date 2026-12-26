import { describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createTestEnv, signIn } from "../testing.ts";
import { overloadedD1, recordPrimaryQueries } from "../testing-d1.ts";
import { createAuth, withBackgroundWork } from "./auth.ts";

// The OAuth provider's check, as an instance starts, that each of its resources has a row.
const resourceReads = (queries: string[]) =>
  queries.filter((query) => query.includes('"oauth_resource"')).length;

describe("the auth instance", () => {
  test("requests share the one that started, so only the first reads the OAuth resources", async () => {
    const base = await createTestEnv();
    const { cookie } = await signIn(base);
    const { d1, queries } = recordPrimaryQueries(base.DB);
    const env = { ...base, DB: d1 };
    const me = () => app.request("/api/me", { headers: { cookie } }, env);

    expect((await me()).status).toBe(200);
    const starting = resourceReads(queries);
    expect(starting).toBeGreaterThan(0);

    expect((await me()).status).toBe(200);
    expect((await me()).status).toBe(200);
    expect(resourceReads(queries)).toBe(starting);
    expect(createAuth(env)).toBe(createAuth(env));
  });

  test("requests that arrive before one has started each build their own", async () => {
    const env = await createTestEnv();
    const first = createAuth(env);
    const second = createAuth(env);
    expect(second).not.toBe(first);
    await Promise.all([first.$context, second.$context]);
    expect([first, second]).toContain(createAuth(env));
  });

  test("one that couldn't read its resources while starting isn't kept", async () => {
    const base = await createTestEnv();
    let overloadEndsAt = Infinity;
    const env = { ...base, DB: overloadedD1(base.DB, () => overloadEndsAt) };
    const troubled = createAuth(env);
    await troubled.$context;

    overloadEndsAt = 0;
    const healthy = createAuth(env);
    expect(healthy).not.toBe(troubled);
    await healthy.$context;
    expect(createAuth(env)).toBe(healthy);
  });

  test("hosts that share the session cookie get their own instance", async () => {
    const env = await createTestEnv({ env: { SESSION_COOKIE_DOMAIN: "relayrun.workers.dev" } });
    const preview = createAuth(env, "pr-1-app.relayrun.workers.dev");
    const production = createAuth(env, "app.relayrunner.dev");
    await Promise.all([preview.$context, production.$context]);

    expect(createAuth(env, "pr-2-app.relayrun.workers.dev")).toBe(preview);
    expect(createAuth(env, "app.relayrunner.dev")).toBe(production);
    expect(createAuth(env)).toBe(production);
    expect(preview.options.advanced?.crossSubDomainCookies?.domain).toBe("relayrun.workers.dev");
    expect(production.options.advanced).toBeUndefined();
  });

  test("a hook's mail goes to the waitUntil of the request it runs in", async () => {
    const env = await createTestEnv();
    const { internalAdapter } = await createAuth(env).$context;
    const newUser = (name: string) =>
      internalAdapter.createUser(
        { name, email: `${name}@example.com`, emailVerified: true },
        { method: "admin" },
      );

    const one = vi.fn();
    const other = vi.fn();
    await withBackgroundWork(one, () => newUser("one"));
    await withBackgroundWork(other, () => newUser("other"));
    // The welcome email and the Loops contact, each time.
    expect(one).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(2);

    // With no request to outlive, the hook waits for them itself.
    await newUser("none");
    expect(one).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(2);
  });
});

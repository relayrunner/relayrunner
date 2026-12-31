// A provider whose own adapter calls its API (not the Provider API spec) saves only a key in its
// console, and its adapter gets that key. No such adapter is in the catalog yet, so this gives
// Luxor one.
import type { ProviderAdapter } from "@relayrunner/provider-adapter";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "../../app.ts";
import { createDb } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { computeKind, providerConnection } from "../compute/adapters.ts";
import { providerApiCredentials } from "../connections/provider-api-config.ts";
import * as testing from "../../testing.ts";
import { accessEnv, accessJwt } from "../../testing-access.ts";

const { ownAdapter } = vi.hoisted(() => ({
  ownAdapter: {
    start: async () => ({ ok: false, refusal: null, message: "not in this test" }),
    status: async () => "unknown",
    cancel: async () => "unknown",
    usage: async () => null,
  } satisfies ProviderAdapter<unknown>,
}));

vi.mock("@relayrunner/provider-catalog/adapters", async () => {
  const { providerApiAdapter } = await import("@relayrunner/provider-adapter/provider-api");
  return { ADAPTERS: { mock: providerApiAdapter(), luxor: ownAdapter } };
});

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    ...accessEnv,
    PROVIDER_TOKEN_KEY: { get: async () => btoa("k".repeat(32)) },
  } as Env;
});

const call = (cookie: string, body?: unknown, method = "GET") =>
  testing.call(env, "/provider-account/api", cookie, body, method);

async function providerWorkspace(provider: string) {
  const { cookie: signedIn } = await testing.signIn(env);
  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    "Provider org",
    `${provider}-org`,
  );
  const op = await testing.signInOperator(env);
  const linked = await app.request(
    `/api/admin/providers/${provider}/workspace`,
    {
      method: "PUT",
      headers: {
        cookie: op.cookie,
        "content-type": "application/json",
        "Cf-Access-Jwt-Assertion": await accessJwt(),
      },
      body: JSON.stringify({ workspace: workspace.slug }),
    },
    env,
  );
  expect(linked.status).toBe(200);
  return { workspace, cookie };
}

describe("a provider with its own adapter", () => {
  test("is told apart from Provider API providers and ones with no adapter yet", () => {
    expect(computeKind("luxor")).toBe("adapter");
    expect(computeKind("mock")).toBe("api");
    expect(computeKind("warpbuild")).toBe("api");
  });

  test("saves only a key in its console, and its adapter gets that key", async () => {
    const { cookie } = await providerWorkspace("luxor");
    const empty = await call(cookie);
    expect(await empty.json()).toEqual({
      kind: "adapter",
      baseUrl: null,
      keyHint: null,
      updatedAt: null,
    });
    const db = createDb(env.DB);
    expect(await providerConnection(env, db, "luxor" as SandboxProviderId, "ws-1")).toBeNull();

    // A base URL is ignored, and the first save still needs a key.
    expect((await call(cookie, {}, "PUT")).status).toBe(400);
    const res = await call(
      cookie,
      { baseUrl: "https://ignored.example", apiKey: "lx_abcd9876" },
      "PUT",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ kind: "adapter", baseUrl: null, keyHint: "9876" });
    expect(JSON.stringify(body)).not.toContain("lx_abcd");
    expect(await providerApiCredentials(db, env, "luxor")).toEqual({
      baseUrl: null,
      key: "lx_abcd9876",
    });

    const connection = await providerConnection(env, db, "luxor" as SandboxProviderId, "ws-1");
    expect(connection).toEqual({
      adapter: ownAdapter,
      account: { key: "lx_abcd9876", customer: expect.stringMatching(/^cus-/) },
      customer: expect.stringMatching(/^cus-/),
    });
  });
});

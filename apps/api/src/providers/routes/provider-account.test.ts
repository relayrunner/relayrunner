import type { CatalogProvider } from "@relayrunner/providers/catalog";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "../../app.ts";
import { createDb } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { providerApiSettings } from "../compute/provider-api.ts";
import { providerApiCredentials } from "../connections/provider-api-config.ts";
import { findIntegrationProblems } from "../../operator/integration-issues.ts";
import * as testing from "../../testing.ts";
import { accessEnv, accessJwt } from "../../testing-access.ts";

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    ...accessEnv,
    // Seals the Provider API key; 32 bytes, base64.
    PROVIDER_TOKEN_KEY: { get: async () => btoa("k".repeat(32)) },
  } as Env;
});

afterEach(() => vi.unstubAllGlobals());

type Account = {
  provider: CatalogProvider;
  check: { checkedAt: string; error: string | null } | null;
  prices: { rate: string; per: string; history: { usd: number; from: string }[] }[];
  waiting: unknown[];
};

const account = (cookie: string, body?: unknown, method = "PUT", path = "") =>
  testing.call(env, `/provider-account${path}`, cookie, body, method);

async function link(provider: string, workspace: string | null) {
  const op = await testing.signInOperator(env);
  return app.request(
    `/api/admin/providers/${provider}/workspace`,
    {
      method: "PUT",
      headers: {
        cookie: op.cookie,
        "content-type": "application/json",
        "Cf-Access-Jwt-Assertion": await accessJwt(),
      },
      body: JSON.stringify({ workspace }),
    },
    env,
  );
}

let workspaces = 0;
/** A workspace of its own, linked to `provider`. */
async function providerWorkspace(provider: string) {
  workspaces += 1;
  const slug = `provider-org-${workspaces}`;
  const { cookie: signedIn } = await testing.signIn(env);
  const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "Provider org", slug);
  expect((await link(provider, slug)).status).toBe(200);
  return { workspace, cookie };
}

describe("/api/provider-account", () => {
  test("is only for a workspace an operator linked to a provider", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { cookie } = await testing.createWorkspace(env, signedIn, "Someone", "someone");
    const res = await account(cookie);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "PROVIDER_NOT_LINKED" } });
    expect((await link("depot", "no-such-workspace")).status).toBe(404);
  });

  test("a linked workspace sees its provider, and the link shows on the workspace", async () => {
    const { cookie } = await providerWorkspace("depot");
    const res = await account(cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Account;
    expect(body.provider).toMatchObject({ id: "depot", name: "Depot" });
    // Its rates and what each costs, from the price book.
    expect(body.prices.length).toBeGreaterThan(0);
    expect(body.prices[0]).toMatchObject({ per: expect.any(String) });
    expect(body.prices[0]!.history[0]).toMatchObject({ usd: expect.any(Number) });
    const current = await (await testing.call(env, "/workspaces/current", cookie)).json();
    expect(current).toMatchObject({ provider: "depot" });
    // One workspace speaks for one provider.
    const slug = `provider-org-${workspaces}`;
    expect((await link("namespace", slug)).status).toBe(409);
    await link("depot", null);
  });

  test("owners edit the listing and it shows in Activity; members only look", async () => {
    const { workspace, cookie } = await providerWorkspace("warpbuild");
    const before = ((await (await account(cookie)).json()) as Account).provider;
    const res = await account(cookie, {
      summary: "Fast runners.",
      setup: before.setup,
      docsUrl: "https://warpbuild.example/docs",
      dashboardUrl: before.dashboardUrl,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Account).provider).toMatchObject({
      summary: "Fast runners.",
      docsUrl: "https://warpbuild.example/docs",
      name: before.name,
      labels: before.labels,
    });
    const events = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.provider_listing'",
    )
      .bind(workspace.id)
      .all<{ data: string }>();
    expect(events.results.map((row) => JSON.parse(row.data))).toEqual([
      { provider: "warpbuild", change: "listing", via: "dashboard" },
    ]);

    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await account(member.cookie)).status).toBe(200);
    expect((await account(member.cookie, { summary: "Nope." })).status).toBe(403);
    expect((await account(cookie, { summary: "x", docsUrl: "http://plain" })).status).toBe(400);
  });

  test("owners set compliance details, and a listing save keeps them", async () => {
    const { workspace, cookie } = await providerWorkspace("blacksmith");
    const compliance = {
      dataPolicyUrl: "https://blacksmith.example/data",
      privacyPolicyUrl: "https://blacksmith.example/privacy",
      termsUrl: "",
      zeroDataRetention: "yes",
      soc2: "type_2",
      region: "other",
      regionOther: "Asia Pacific",
      subprocessors: "  AWS\nCloudflare  ",
      operatingSince: "2023-01",
    };
    const res = await account(cookie, compliance, "PUT", "/compliance");
    expect(res.status).toBe(200);
    const saved = {
      ...compliance,
      termsUrl: null,
      subprocessors: "AWS\nCloudflare",
    };
    expect(((await res.json()) as Account).provider.compliance).toEqual(saved);

    const before = ((await (await account(cookie)).json()) as Account).provider;
    const listing = await account(cookie, { summary: "Faster runners.", setup: before.setup });
    expect(((await listing.json()) as Account).provider.compliance).toEqual(saved);

    const events = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.provider_listing'",
    )
      .bind(workspace.id)
      .all<{ data: string }>();
    expect(events.results.map((row) => JSON.parse(row.data).change)).toEqual([
      "compliance",
      "listing",
    ]);

    const bad = (body: object) => account(cookie, { ...compliance, ...body }, "PUT", "/compliance");
    expect((await bad({ soc2: "type_3" })).status).toBe(400);
    expect((await bad({ zeroDataRetention: "maybe" })).status).toBe(400);
    expect((await bad({ termsUrl: "http://plain" })).status).toBe(400);
    expect((await bad({ region: "mars" })).status).toBe(400);
    expect((await bad({ regionOther: "" })).status).toBe(400);
    expect((await bad({ operatingSince: "2023-13" })).status).toBe(400);
    expect((await bad({ operatingSince: "Jan 2023" })).status).toBe(400);
    // Only Other keeps its name.
    const us = await account(cookie, { ...compliance, region: "us" }, "PUT", "/compliance");
    expect(((await us.json()) as Account).provider.compliance).toMatchObject({
      region: "us",
      regionOther: null,
    });
    // Owners can't make their provider Verified: only operators set that.
    const trusted = await account(
      cookie,
      { ...compliance, trust: "verified" },
      "PUT",
      "/compliance",
    );
    expect(((await trusted.json()) as Account).provider.trust).toBeNull();
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await account(member.cookie, compliance, "PUT", "/compliance")).status).toBe(403);
  });

  test("hiding takes the listing off the Providers page", async () => {
    const { cookie } = await providerWorkspace("warpbuild");
    const res = await account(cookie, {}, "POST", "/hide");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Account).provider.status).toBe("hidden");
  });

  test("saving a price file reads it, Check now reads it at most once a minute, and a broken file is a problem to tell", async () => {
    const { workspace, cookie } = await providerWorkspace("namespace");
    const current = ((await (await account(cookie)).json()) as Account).provider;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 200 })),
    );
    const saved = await account(cookie, {
      summary: current.summary,
      priceUrl: "https://namespace.example/.well-known/runner-prices.json",
    });
    expect(((await saved.json()) as Account).check?.error).toBeTruthy();
    expect((await account(cookie, {}, "POST", "/check")).status).toBe(429);

    vi.setSystemTime(Date.now() + 61_000);
    const res = await account(cookie, {}, "POST", "/check");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Account).check?.error).toBeTruthy();
    vi.useRealTimers();

    const problems = await findIntegrationProblems(createDb(env.DB));
    expect(problems).toContainEqual(
      expect.objectContaining({
        kind: "price-file",
        workspaceId: workspace.id,
        providerName: "Namespace",
      }),
    );
  });

  describe("an operator's console for any provider", () => {
    async function operatorCall(provider: string, body?: unknown, method = "PUT", path = "") {
      const op = await testing.signInOperator(env);
      return app.request(
        `/api/admin/provider-account/${provider}${path}`,
        {
          method: body === undefined ? "GET" : method,
          headers: {
            cookie: op.cookie,
            "content-type": "application/json",
            origin: env.BETTER_AUTH_URL,
            "Cf-Access-Jwt-Assertion": await accessJwt(),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        },
        env,
      );
    }

    test("opens a provider no workspace speaks for, and edits it", async () => {
      const res = await operatorCall("starsling");
      expect(res.status).toBe(200);
      const before = ((await res.json()) as Account).provider;
      expect(before.id).toBe("starsling");
      const saved = await operatorCall("starsling", { ...before, summary: "Edited by us." });
      expect(saved.status).toBe(200);
      expect(((await saved.json()) as Account).provider.summary).toBe("Edited by us.");
      const compliance = await operatorCall(
        "starsling",
        { soc2: "in_progress" },
        "PUT",
        "/compliance",
      );
      expect(((await compliance.json()) as Account).provider.compliance).toMatchObject({
        soc2: "in_progress",
        zeroDataRetention: null,
      });
      const hidden = await operatorCall("starsling", {}, "POST", "/hide");
      expect(((await hidden.json()) as Account).provider.status).toBe("hidden");
    });

    test("edits a linked provider, and the change shows in that workspace's Activity", async () => {
      const { workspace } = await providerWorkspace("lizard");
      const before = ((await (await operatorCall("lizard")).json()) as Account).provider;
      expect((await operatorCall("lizard", { ...before, summary: "Operator edit." })).status).toBe(
        200,
      );
      const events = await env.DB.prepare(
        "select data from activity_event where workspace_id = ? and type = 'settings.provider_listing'",
      )
        .bind(workspace.id)
        .all<{ data: string }>();
      expect(events.results.map((row) => JSON.parse(row.data))).toEqual([
        { provider: "lizard", change: "listing", via: "dashboard" },
      ]);
    });

    test("asks for only a key for PC Place, while it's Hidden", async () => {
      const saved = await operatorCall("pcplace", { apiKey: "pc_test1234" }, "PUT", "/api");
      expect(saved.status).toBe(200);
      const body = await (await operatorCall("pcplace", undefined, "GET", "/api")).json();
      expect(body).toMatchObject({ kind: "adapter", baseUrl: null, keyHint: "1234" });
      expect(JSON.stringify(body)).not.toContain("pc_test");
    });

    test("refuses GitHub, Other and unknown ids, and anyone who isn't an operator", async () => {
      expect((await operatorCall("github")).status).toBe(404);
      expect((await operatorCall("other")).status).toBe(404);
      expect((await operatorCall("no-such-provider")).status).toBe(404);
      // A provider's own workspace can't reach another provider's console.
      const { cookie } = await providerWorkspace("boat");
      const res = await app.request(
        "/api/admin/provider-account/depot",
        { headers: { cookie, "Cf-Access-Jwt-Assertion": await accessJwt() } },
        env,
      );
      expect(res.status).toBe(403);
    });
  });

  test("owners save the API base URL and key; and the key never comes back", async () => {
    const { workspace, cookie } = await providerWorkspace("warpbuild");
    const empty = await account(cookie, undefined, "GET", "/api");
    expect(await empty.json()).toEqual({
      kind: "api",
      baseUrl: null,
      keyHint: null,
      updatedAt: null,
    });
    // The first save needs a key, and only https.
    const url = "https://api.warpbuild.example/v1/relayrunner/";
    expect((await account(cookie, { baseUrl: url }, "PUT", "/api")).status).toBe(400);
    expect(
      (await account(cookie, { baseUrl: "http://plain", apiKey: "sk_1" }, "PUT", "/api")).status,
    ).toBe(400);
    const res = await account(cookie, { baseUrl: url, apiKey: "sk_test_abcd1234" }, "PUT", "/api");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      baseUrl: "https://api.warpbuild.example/v1/relayrunner",
      keyHint: "1234",
    });
    expect(JSON.stringify(body)).not.toContain("sk_test");
    const db = createDb(env.DB);
    expect(await providerApiCredentials(db, env, "warpbuild")).toEqual({
      baseUrl: "https://api.warpbuild.example/v1/relayrunner",
      key: "sk_test_abcd1234",
    });
    // Runner starts read it from here, ahead of any Worker secret.
    expect(await providerApiSettings(env, db, "warpbuild" as SandboxProviderId)).toEqual({
      baseUrl: "https://api.warpbuild.example/v1/relayrunner",
      key: "sk_test_abcd1234",
    });
    // A blank key keeps the saved one.
    await account(cookie, { baseUrl: "https://other.example" }, "PUT", "/api");
    expect(await providerApiCredentials(db, env, "warpbuild")).toEqual({
      baseUrl: "https://other.example",
      key: "sk_test_abcd1234",
    });
    const events = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.provider_listing'",
    )
      .bind(workspace.id)
      .all<{ data: string }>();
    expect(events.results.map((row) => JSON.parse(row.data).change)).toEqual(["api", "api"]);
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await account(member.cookie, undefined, "GET", "/api")).status).toBe(200);
    expect(
      (await account(member.cookie, { baseUrl: url, apiKey: "x" }, "PUT", "/api")).status,
    ).toBe(403);
  });
});

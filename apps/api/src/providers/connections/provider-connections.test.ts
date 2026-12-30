import { readFileSync } from "node:fs";
import type { CliRequest, CliResponse } from "@relayrunner/blacksmith-cli/protocol";
import { BILLING_PROVIDER_IDS } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { resetDays } from "../minutes/reset-days.ts";
import { chooseWorkspace, disconnectProvider, listConnections } from "./provider-connections.ts";
import {
  purgeOldProviderUsage,
  saveUsage,
  syncConnection,
  syncProviderConnections,
  syncWindow,
} from "./provider-sync.ts";
import { openToken, sealToken, TokenKeyError } from "./provider-tokens.ts";
import * as testing from "../../testing.ts";

const KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const sent: unknown[] = [];
const delayed: { body: unknown; delaySeconds?: number }[] = [];
let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv({
    env: {
      PROVIDER_TOKEN_KEY: { get: async () => KEY },
      INSTALLATION_TASKS: {
        sendBatch: async (messages: { body: unknown }[]) => {
          sent.push(...messages.map((m) => m.body));
        },
        send: async (body: unknown, options?: { delaySeconds?: number }) => {
          delayed.push({ body, delaySeconds: options?.delaySeconds });
        },
      } as unknown as Env["INSTALLATION_TASKS"],
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
  delayed.length = 0;
});

const fixture = (name: string) =>
  readFileSync(new URL(`./billing/fixtures/${name}`, import.meta.url), "utf8");

const json = (body: string | object, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Answers Depot's API from the fixtures, and refuses any token but `good-token`. */
function stubDepot() {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (!url.startsWith("https://api.depot.dev/")) throw new Error(`unexpected ${url}`);
    if (auth !== "Bearer good-token-1234") return json({ code: "unauthenticated" }, 401);
    if (url.endsWith("/ListGithubActionsConnections"))
      return json(fixture("depot-connections.json"));
    if (url.endsWith("/GetGithubActionsUsageProjection"))
      return json({ periodStart: "2026-11-09T00:00:00Z", periodEnd: "2026-12-09T00:00:00Z" });
    const body = JSON.parse(String(init?.body)) as { pageToken?: string };
    return json(fixture(body.pageToken ? "depot-jobs-page-2.json" : "depot-jobs-page-1.json"));
  });
}

async function owner() {
  const { cookie } = await testing.signIn(env);
  return testing.createWorkspace(env, cookie, "Acme", `acme-${crypto.randomUUID().slice(0, 8)}`);
}

const connect = (cookie: string, provider: string, body: unknown) =>
  testing.call(env, `/providers/${provider}/connection`, cookie, body, "PUT");

describe("choosing the workspace for a CLI connection", () => {
  const workspace = (slug: string, accountLogin: string | null) => ({
    id: `id-${slug}`,
    name: slug,
    slug,
    accountLogin,
  });
  const installed = workspace("acme-ci", "acme");
  const named = workspace("acme", null);
  const other = workspace("other", "other");

  test("takes the one installed on the organization", () => {
    expect(chooseWorkspace([installed, other], "ACME", undefined)).toBe(installed);
  });

  test("else the one named like the organization", () => {
    expect(chooseWorkspace([named, other], "acme", undefined)).toBe(named);
    expect(chooseWorkspace([{ ...named, slug: "acme-2" }, other], "Acme", undefined)?.id).toBe(
      named.id,
    );
    // Two installed on it: the one named like it.
    const alsoInstalled = { ...installed, id: "id-acme", name: "acme", slug: "acme" };
    expect(chooseWorkspace([installed, alsoInstalled], "acme", undefined)).toBe(alsoInstalled);
  });

  test("asks when none or several fit", () => {
    expect(chooseWorkspace([other, workspace("third", null)], "acme", undefined)).toBeNull();
    expect(
      chooseWorkspace(
        [installed, { ...installed, id: "id-2", slug: "acme-cd" }],
        "acme",
        undefined,
      ),
    ).toBeNull();
    expect(chooseWorkspace([named, other], undefined, undefined)).toBeNull();
  });

  test("a named workspace wins over the organization", () => {
    expect(chooseWorkspace([installed, other], "acme", "other")).toBe(other);
  });
});

describe("provider tokens", () => {
  test("seal and open round-trip, and a token can't be opened for another workspace", async () => {
    const sealed = await sealToken(env, "ws_1", "depot", "secret-token");
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain("secret-token");
    expect(await openToken(env, "ws_1", "depot", sealed)).toBe("secret-token");
    await expect(openToken(env, "ws_2", "depot", sealed)).rejects.toThrow();
    await expect(openToken(env, "ws_1", "warpbuild", sealed)).rejects.toThrow();
  });

  test("without a key, sealing fails with TokenKeyError", async () => {
    await expect(sealToken({}, "ws", "depot", "t")).rejects.toBeInstanceOf(TokenKeyError);
    const short = { PROVIDER_TOKEN_KEY: { get: async () => btoa("too short") } };
    await expect(sealToken(short, "ws", "depot", "t")).rejects.toBeInstanceOf(TokenKeyError);
  });
});

describe("connecting a provider", () => {
  test("lists every connectable provider, not connected, for any member", async () => {
    const { cookie } = await owner();
    const response = await testing.call(env, "/providers/connections", cookie);
    expect(response.status).toBe(200);
    const { connections } = (await response.json()) as { connections: { provider: string }[] };
    expect(connections.map((c) => c.provider)).toEqual(BILLING_PROVIDER_IDS);
    expect(connections.find((c) => c.provider === "namespace")).toMatchObject({
      connected: false,
      options: { region: "us" },
    });
  });

  test("an owner saves a token that works: encrypted, hinted, never returned, and synced", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    const response = await connect(cookie, "depot", { token: " good-token-1234 " });
    expect(response.status).toBe(200);
    const view = (await response.json()) as Record<string, unknown>;
    expect(view).toMatchObject({
      provider: "depot",
      connected: true,
      tokenHint: "1234",
      accountName: "acme",
      failure: null,
    });
    expect(JSON.stringify(view)).not.toContain("good-token");

    const row = await env.DB.prepare(
      "select token from provider_connection where workspace_id = ? and provider = 'depot'",
    )
      .bind(workspace.id)
      .first<{ token: string }>();
    expect(row!.token).not.toContain("good-token");
    expect(await openToken(env, workspace.id, "depot", row!.token)).toBe("good-token-1234");
    expect(sent).toEqual([{ kind: "provider-sync", workspaceId: workspace.id, provider: "depot" }]);
  });

  test("a token the provider refuses isn't saved", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    const response = await connect(cookie, "depot", { token: "wrong-token-0000" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_TOKEN_REJECTED" } });
    const row = await env.DB.prepare("select 1 from provider_connection where workspace_id = ?")
      .bind(workspace.id)
      .first();
    expect(row).toBeNull();
  });

  test("an unreachable provider is a 502, and a bad option or provider is refused", async () => {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    const { cookie } = await owner();
    expect((await connect(cookie, "depot", { token: "good-token-1234" })).status).toBe(502);
    const badRegion = await connect(cookie, "namespace", {
      token: "good-token-1234",
      options: { region: "mars" },
    });
    expect(await badRegion.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect((await connect(cookie, "buildjet", { token: "good-token-1234" })).status).toBe(404);
    expect((await connect(cookie, "depot", { token: "short" })).status).toBe(400);
  });

  test("without the encryption key, saving says storage isn't available", async () => {
    stubDepot();
    const noKey = { ...env, PROVIDER_TOKEN_KEY: undefined };
    const { cookie } = await owner();
    const response = await testing.call(
      noKey,
      "/providers/depot/connection",
      cookie,
      { token: "good-token-1234" },
      "PUT",
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "TOKEN_STORAGE_UNAVAILABLE" } });
  });

  test("a member can look but not connect, test or remove", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const { cookie: member } = await testing.joinWorkspace(env, workspace.id, "member");
    expect((await testing.call(env, "/providers/connections", member)).status).toBe(200);
    expect((await connect(member, "depot", { token: "good-token-1234" })).status).toBe(403);
    expect((await testing.call(env, "/providers/depot/connection/test", member, {})).status).toBe(
      403,
    );
    expect(
      (await testing.call(env, "/providers/depot/connection", member, {}, "DELETE")).status,
    ).toBe(403);
  });

  test("testing a saved token reports whether it still works", async () => {
    stubDepot();
    const { cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const ok = await testing.call(env, "/providers/depot/connection/test", cookie, {});
    expect(await ok.json()).toMatchObject({ ok: true, connection: { accountName: "acme" } });

    // The token was revoked at Depot since.
    vi.stubGlobal("fetch", async () => json({ code: "unauthenticated" }, 401));
    const revoked = await testing.call(env, "/providers/depot/connection/test", cookie, {});
    expect(await revoked.json()).toMatchObject({
      ok: false,
      error: "PROVIDER_TOKEN_REJECTED",
      connection: { failure: "token_rejected" },
    });
    const notConnected = await testing.call(
      env,
      "/providers/warpbuild/connection/test",
      cookie,
      {},
    );
    expect(notConnected.status).toBe(404);
  });

  test("a Quiet Robot key without a card there ends a week after it's saved, and a new one starts over", async () => {
    let plan: { plan: { id: string }; limits: { concurrent: number } | null } = {
      plan: { id: "free" },
      limits: { concurrent: 1 },
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
      json(String(input).endsWith("/usage") ? plan : { credit: { ready: true, status: "credit" } }),
    );
    const { cookie, workspace } = await owner();
    const db = createDb(env.DB);
    const daysLeft = (keyEndsAt: string) =>
      Math.round((Date.parse(keyEndsAt) - Date.now()) / 86_400_000);
    const save = async () => {
      const response = await connect(cookie, "quietrobot", { token: "qr_live_1234" });
      expect(response.status).toBe(200);
      return ((await response.json()) as { keyEndsAt: string | null }).keyEndsAt;
    };
    expect(daysLeft((await save())!)).toBe(7);
    await db
      .update(schema.providerConnection)
      .set({ createdAt: new Date(Date.now() - 5 * 86_400_000) })
      .where(eq(schema.providerConnection.workspaceId, workspace.id));
    const [view] = await listConnections(db, workspace.id, new Date(), "quietrobot");
    expect(daysLeft(view!.keyEndsAt!)).toBe(2);
    expect(daysLeft((await save())!)).toBe(7);
    plan = { plan: { id: "pro" }, limits: null };
    expect(await save()).toBeNull();
  });

  test("removing a connection forgets the token and keeps what it synced", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    await syncConnection(env, workspace.id, "depot");
    const removed = await testing.call(env, "/providers/depot/connection", cookie, {}, "DELETE");
    expect(await removed.json()).toMatchObject({ connected: false, tokenHint: null });
    const count = (table: string) =>
      env.DB.prepare(`select count(*) as n from ${table} where workspace_id = ?`)
        .bind(workspace.id)
        .first<{ n: number }>();
    expect((await count("provider_connection"))!.n).toBe(0);
    // Reports still count the jobs it synced.
    expect((await count("provider_job_usage"))!.n).toBeGreaterThan(0);
  });

  test("disconnecting the provider deletes its token too", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const path = `/workspaces/${workspace.id}/providers/depot/disconnect`;
    expect(await (await testing.call(env, path, cookie)).json()).toMatchObject({ account: true });
    const done = await testing.call(env, path, cookie, {});
    expect(await done.json()).toMatchObject({ account: true });
    const row = await env.DB.prepare("select 1 from provider_connection where workspace_id = ?")
      .bind(workspace.id)
      .first();
    expect(row).toBeNull();
  });

  test("connecting, replacing and removing a token each show in Activity, without the token", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    await connect(cookie, "depot", { token: "good-token-1234" });
    await testing.call(env, "/providers/depot/connection", cookie, {}, "DELETE");
    // Removing again changes nothing, so it isn't noted.
    await testing.call(env, "/providers/depot/connection", cookie, {}, "DELETE");
    const { results } = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.provider_connection' order by rowid",
    )
      .bind(workspace.id)
      .all<{ data: string }>();
    expect(results.map((row) => JSON.parse(row.data))).toEqual([
      expect.objectContaining({ provider: "depot", change: "connected" }),
      expect.objectContaining({ provider: "depot", change: "replaced" }),
      expect.objectContaining({ provider: "depot", change: "removed" }),
    ]);
    expect(results.some((row) => row.data.includes("good-token"))).toBe(false);
  });
});

describe("Blacksmith", () => {
  /**
   * A BLACKSMITH_SYNCER binding that answers from the fixtures, and refuses any token but one. The
   * token is for the organization it's logged in with, or `installedOn`.
   */
  function withBlacksmith(installedOn?: string) {
    const requests: CliRequest[] = [];
    const ran: string[] = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (workspaceId: string) => ({
        run: async (request: CliRequest): Promise<CliResponse> => {
          requests.push(request);
          ran.push(workspaceId);
          if (request.token !== "1234|good-secret")
            return { ok: false, reason: "auth", message: "401 Unauthorized" };
          return {
            ok: true,
            usage: {
              ...JSON.parse(fixture("blacksmith-usage.json")),
              installation: { installation_name: installedOn ?? request.organization },
            },
            jobPages: request.kind === "usage" ? [JSON.parse(fixture("blacksmith-jobs.json"))] : [],
          };
        },
      }),
    };
    return {
      env: { ...env, BLACKSMITH_SYNCER: namespace as unknown as Env["BLACKSMITH_SYNCER"] },
      requests,
      ran,
    };
  }

  test("connecting checks the org token in the container, defaulting to the workspace's org", async () => {
    const blacksmith = withBlacksmith();
    const { workspace, cookie } = await owner();
    const put = (body: unknown) =>
      testing.call(blacksmith.env, "/providers/blacksmith/connection", cookie, body, "PUT");
    const response = await put({ token: "1234|good-secret" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      provider: "blacksmith",
      connected: true,
      accountName: workspace.slug,
      options: { organization: workspace.slug },
    });
    expect(blacksmith.requests).toEqual([
      { kind: "verify", token: "1234|good-secret", organization: workspace.slug },
    ]);
    expect(blacksmith.ran).toEqual([workspace.id]);

    // A token made for another GitHub organization is refused before any run, and so is a
    // malformed one. The workspace's own, in any case, is fine.
    const other = await put({ token: "1234|good-secret", options: { organization: "other-org" } });
    expect(await other.json()).toMatchObject({
      error: { code: "PROVIDER_ORGANIZATION_MISMATCH" },
    });
    const bad = await put({ token: "1234|good-secret", options: { organization: "no spaces" } });
    expect(await bad.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(blacksmith.requests).toHaveLength(1);
    const same = await put({
      token: "1234|good-secret",
      options: { organization: workspace.slug.toUpperCase() },
    });
    expect(same.status).toBe(200);

    const refused = await put({ token: "1234|wrong-secret" });
    expect(await refused.json()).toMatchObject({ error: { code: "PROVIDER_TOKEN_REJECTED" } });
  });

  test("a token Blacksmith says is for another organization isn't saved", async () => {
    const blacksmith = withBlacksmith("someone-else");
    const { workspace, cookie } = await owner();
    const response = await testing.call(
      blacksmith.env,
      "/providers/blacksmith/connection",
      cookie,
      { token: "1234|good-secret" },
      "PUT",
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "PROVIDER_ORGANIZATION_MISMATCH" },
    });
    const row = await env.DB.prepare("select 1 from provider_connection where workspace_id = ?")
      .bind(workspace.id)
      .first();
    expect(row).toBeNull();
  });

  test("a sync reads usage through the container and stores each job and day", async () => {
    const blacksmith = withBlacksmith();
    const { workspace, cookie } = await owner();
    await testing.call(
      blacksmith.env,
      "/providers/blacksmith/connection",
      cookie,
      { token: "1234|good-secret" },
      "PUT",
    );
    const now = new Date("2026-11-20T19:00:00Z");
    await syncConnection(blacksmith.env, workspace.id, "blacksmith", now);
    expect(blacksmith.requests.at(-1)).toEqual({
      kind: "usage",
      token: "1234|good-secret",
      organization: workspace.slug,
      start: "2026-10-21T00:00:00.000Z",
      end: "2026-11-20T19:00:00.000Z",
    });
    const db = createDb(env.DB);
    const jobs = await db
      .select()
      .from(schema.providerJobUsage)
      .where(eq(schema.providerJobUsage.workspaceId, workspace.id));
    expect(jobs).toHaveLength(5);
    const days = await db
      .select()
      .from(schema.providerDailyUsage)
      .where(eq(schema.providerDailyUsage.workspaceId, workspace.id));
    expect(new Set(days.map((day) => day.unit))).toEqual(
      new Set(["billable_minutes", "runtime_minutes"]),
    );
    const [connection] = await listConnections(db, workspace.id, now, "blacksmith");
    expect(connection).toMatchObject({ failure: null, lastSyncedAt: now.toISOString() });
  });

  test("without the container binding, connecting says Blacksmith can't be reached", async () => {
    const { cookie } = await owner();
    const response = await connect(cookie, "blacksmith", { token: "1234|good-secret" });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_UNREACHABLE" } });
  });
});

describe("syncing", () => {
  test("a first sync reads 30 days; later ones start 7 hours before the last ended", () => {
    const now = new Date("2026-11-13T00:00:00Z");
    expect(syncWindow(null, now).start).toEqual(new Date("2026-10-14T00:00:00Z"));
    expect(syncWindow(new Date("2026-11-12T23:00:00Z"), now).start).toEqual(
      new Date("2026-11-12T16:00:00Z"),
    );
    // Never further back than providers keep.
    expect(syncWindow(new Date("2026-01-01T00:00:00Z"), now).start).toEqual(
      new Date("2026-08-16T00:00:00Z"),
    );
  });

  test("a sync stores each job once, records where it got to, and the list sums it", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    const now = new Date();
    await syncConnection(env, workspace.id, "depot", now);
    // Seeing the same jobs again replaces them.
    await syncConnection(env, workspace.id, "depot", now);

    const jobs = await createDb(env.DB)
      .select()
      .from(schema.providerJobUsage)
      .where(eq(schema.providerJobUsage.workspaceId, workspace.id));
    expect(jobs.map((j) => j.jobId).sort()).toEqual(["41000000001", "41000000002"]);

    // The fixture's jobs finished on 2026-11-12: 186 + 38 billable seconds, and Depot gives no cost.
    const connections = await listConnections(
      createDb(env.DB),
      workspace.id,
      new Date("2026-11-13T00:00:00Z"),
    );
    expect(connections.find((c) => c.provider === "depot")).toMatchObject({
      lastSyncedAt: now.toISOString(),
      recent: { jobs: 2, billableMinutes: 4, costUsd: null },
    });
  });

  test("a busy provider keeps what was read, and is asked again when it says", async () => {
    const now = new Date("2026-12-24T21:20:00Z");
    const later = new Date("2026-12-24T21:21:30Z");
    let retryAfter: string | null = "90";
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/billing/balance")) return json(fixture("jog-balance.json"));
      if (pathname.endsWith("/billing/days"))
        return json({ days: [{ day: "2026-12-24", charged: 2_500_000, jobs: 3 }] });
      if (!retryAfter)
        return json({ runs: [{ jobId: 7, at: "2026-12-24T20:00:00Z", seconds: 60 }], next: null });
      const headers = { "retry-after": retryAfter };
      return new Response('{"error":"github_limit"}', { status: 429, headers });
    });
    const { workspace, cookie } = await owner();
    expect((await connect(cookie, "jog", { token: "jog-token-1234" })).status).toBe(200);
    const db = createDb(env.DB);
    const rows = async () => {
      const [connection] = await db
        .select()
        .from(schema.providerConnection)
        .where(eq(schema.providerConnection.workspaceId, workspace.id));
      const days = await db
        .select()
        .from(schema.providerDailyUsage)
        .where(eq(schema.providerDailyUsage.workspaceId, workspace.id));
      const jobs = await db
        .select()
        .from(schema.providerJobUsage)
        .where(eq(schema.providerJobUsage.workspaceId, workspace.id));
      return { connection: connection!, days, jobs };
    };
    const sync = (at: Date, retries?: number) =>
      syncConnection(env, workspace.id, "jog", at, retries);
    const task = { kind: "provider-sync", workspaceId: workspace.id, provider: "jog" };

    await sync(now);
    const busy = await rows();
    // The charges are kept, and the next sync still reads the jobs this one couldn't.
    expect(busy.days).toMatchObject([{ costUsd: 2.5, quantity: 3 }]);
    expect(busy.jobs).toEqual([]);
    expect(busy.connection).toMatchObject({
      failure: "error",
      syncedThrough: null,
      lastSyncedAt: now,
    });
    expect(delayed).toEqual([{ body: { ...task, retries: 1 }, delaySeconds: 90 }]);

    // Twice at most, and never for a wait that would reach the next hourly sync.
    delayed.length = 0;
    await sync(now, 2);
    retryAfter = "3000";
    await sync(now);
    expect(delayed).toEqual([]);

    retryAfter = null;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await sync(later, 1);
    expect(JSON.stringify(info.mock.calls)).toContain("provider.sync_retry_worked");
    info.mockRestore();
    const done = await rows();
    expect(done.jobs.map((job) => job.jobId)).toEqual(["7"]);
    expect(done.connection).toMatchObject({ failure: null, error: null, syncedThrough: later });
  });

  test("a Ubicloud connection needs its project, and shows this month's invoice", async () => {
    const project = "pjkkmx0f2vke4h36nk9cm8v8q0";
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === `/project/${project}`) return json({ id: project, name: "acme-ci" });
      if (path.endsWith("/billing/invoice")) return json({ items: [] });
      if (path.endsWith("/billing/invoice/current"))
        return json(fixture("ubicloud-invoice-current.json"));
      throw new Error(`unexpected ${path}`);
    });
    const { workspace, cookie } = await owner();
    const missing = await connect(cookie, "ubicloud", { token: "pat-abc-1234" });
    expect(missing.status).toBe(400);
    // The project's console URL carries its ID.
    const url = `https://console.ubicloud.com/project/${project}/github`;
    const saved = await connect(cookie, "ubicloud", {
      token: "pat-abc-1234",
      options: { project: url },
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ options: { project }, accountName: "acme-ci" });

    await syncConnection(env, workspace.id, "ubicloud", new Date("2026-11-13T00:00:00Z"));
    // The sync passes the workspace's GitHub account, so its own share is kept too.
    const units = await env.DB.prepare(
      "select unit from provider_daily_usage where workspace_id = ? and provider = 'ubicloud' order by unit",
    )
      .bind(workspace.id)
      .all<{ unit: string }>();
    expect(units.results.map((row) => row.unit)).toEqual([
      "account_runner_minutes_month",
      "runner_minutes_month",
    ]);
    const connections = await listConnections(
      createDb(env.DB),
      workspace.id,
      new Date("2026-11-13T01:00:00Z"),
    );
    expect(connections.find((c) => c.provider === "ubicloud")).toMatchObject({
      recent: { jobs: 0 },
      thisMonth: { minutes: 4000, costUsd: 5.8 },
    });
    expect(connections.find((c) => c.provider === "depot")).toMatchObject({ thisMonth: null });
  });

  test("a bill that starts mid-month shows on the card and sets the reset day until disconnected", async () => {
    const period = (day: string) => ({
      period_start: `2026-${day}T00:00:00Z`,
      period_end: "2026-12-12T00:00:00Z",
      subtotal_cents: 950,
      free_tier_minutes_total: 3000,
      free_tier_minutes_remaining: 1000,
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
      String(input).endsWith("/service-tokens/self")
        ? json({
            organization_id: "org-1",
            grants: [{ resource_type: "billing_usage", access_level: "read" }],
          })
        : json({ data: period("11-12") }),
    );
    const { workspace, cookie } = await owner();
    expect((await connect(cookie, "avrea", { token: "avt_abc_1234" })).status).toBe(200);
    const db = createDb(env.DB);
    const now = new Date("2026-12-05T00:00:00Z");
    await syncConnection(env, workspace.id, "avrea", now);
    const [avrea] = await listConnections(db, workspace.id, now, "avrea");
    expect(avrea!.thisMonth).toEqual({ minutes: 2000, costUsd: 9.5 });
    const days = () => resetDays(db, workspace.installationId);
    expect(await days()).toEqual({ resetDays: { avrea: 12 }, reportedDays: { avrea: 12 } });
    await disconnectProvider(db, workspace.id, "avrea");
    expect(await days()).toEqual({ resetDays: {}, reportedDays: {} });
  });

  test("a sync that lists profiles replaces the shapes it had", async () => {
    const { workspace } = await owner();
    const db = createDb(env.DB);
    const shape = (label: string) => ({
      label,
      platform: "linux" as const,
      vcpus: 4,
      memoryGb: 16,
    });
    const save = (shapes?: ReturnType<typeof shape>[]) =>
      saveUsage(db, workspace.id, "namespace", { jobs: [], days: [], shapes }, new Date());
    const labels = async () =>
      (
        await db
          .select({ label: schema.providerRunnerShape.label })
          .from(schema.providerRunnerShape)
          .where(eq(schema.providerRunnerShape.workspaceId, workspace.id))
      ).map((row) => row.label);

    await save([shape("namespace-profile-a"), shape("namespace-profile-b")]);
    await save([shape("namespace-profile-b")]);
    expect(await labels()).toEqual(["namespace-profile-b"]);
    // A sync that couldn't list them keeps the last ones.
    await save();
    expect(await labels()).toEqual(["namespace-profile-b"]);
  });

  test("the hourly cron spreads the syncs out instead of starting them together", async () => {
    stubDepot();
    for (let i = 0; i < 2; i++)
      await connect((await owner()).cookie, "depot", { token: "good-token-1234" });
    const delays: number[] = [];
    await syncProviderConnections({
      ...env,
      INSTALLATION_TASKS: {
        sendBatch: async (messages: { delaySeconds?: number }[]) =>
          void delays.push(...messages.map((message) => message.delaySeconds ?? 0)),
      } as unknown as Env["INSTALLATION_TASKS"],
    });
    expect(delays.length).toBeGreaterThan(1);
    expect(new Set(delays).size).toBe(delays.length);
    expect(Math.max(...delays)).toBeLessThan(20 * 60);
  });

  test("a refused token is recorded on the connection instead of thrown", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    vi.stubGlobal("fetch", async () => json({ code: "unauthenticated" }, 401));
    await syncConnection(env, workspace.id, "depot");
    const row = await env.DB.prepare(
      "select failure, synced_through from provider_connection where workspace_id = ?",
    )
      .bind(workspace.id)
      .first<{ failure: string; synced_through: number | null }>();
    expect(row).toEqual({ failure: "token_rejected", synced_through: null });
  });

  test("the hourly cron queues every connection but a refused one, and drops usage past 90 days", async () => {
    stubDepot();
    const { workspace, cookie } = await owner();
    await connect(cookie, "depot", { token: "good-token-1234" });
    sent.length = 0;
    const now = new Date("2026-11-13T00:00:00Z");
    const db = createDb(env.DB);
    await saveUsage(
      db,
      workspace.id,
      "warpbuild",
      {
        jobs: [
          {
            jobId: "old",
            runId: null,
            repository: null,
            jobName: null,
            runnerLabel: null,
            startedAt: null,
            finishedAt: new Date("2026-07-01T00:00:00Z"),
            billableSeconds: 60,
            queueSeconds: null,
            costUsd: 0.01,
          },
        ],
        days: [
          { day: new Date("2026-07-01T00:00:00Z"), unit: "jobs", quantity: 1, costUsd: 0.01 },
          { day: new Date("2026-11-12T00:00:00Z"), unit: "jobs", quantity: 2, costUsd: 0.02 },
        ],
      },
      now,
    );
    await syncProviderConnections(env);
    const queued = { kind: "provider-sync", workspaceId: workspace.id, provider: "depot" };
    expect(sent).toContainEqual(queued);

    // Nothing is read for an inactive workspace.
    const uninstalled = (at: number | null) =>
      env.DB.prepare(
        "update github_installation set uninstalled_at = ? where id = (select installation_id from workspace where id = ?)",
      )
        .bind(at, workspace.id)
        .run();
    await uninstalled(Date.now());
    sent.length = 0;
    await syncProviderConnections(env);
    expect(sent).not.toContainEqual(queued);
    await uninstalled(null);

    // Once Depot refuses the token, the cron leaves it alone until someone replaces it.
    await env.DB.prepare(
      "update provider_connection set failure = 'token_rejected' where workspace_id = ?",
    )
      .bind(workspace.id)
      .run();
    sent.length = 0;
    await syncProviderConnections(env);
    expect(sent).not.toContainEqual(queued);

    await purgeOldProviderUsage(db, now);
    const left = await env.DB.prepare(
      "select (select count(*) from provider_job_usage where workspace_id = ?1) as jobs, (select count(*) from provider_daily_usage where workspace_id = ?1) as days",
    )
      .bind(workspace.id)
      .first<{ jobs: number; days: number }>();
    expect(left).toEqual({ jobs: 0, days: 1 });
  });
});

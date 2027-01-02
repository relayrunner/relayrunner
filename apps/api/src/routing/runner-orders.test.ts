import { DEFAULT_RUNNER_ORDER } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  jobRunnerOrder,
  presentRunnerOrder,
  resolveRunnerOrder,
  routerNames,
  saveRouterConfig,
} from "./runner-orders.ts";
import * as testing from "../testing.ts";

// Who can push to which repo on GitHub, by repo full name and GitHub user id.
const pushers = new Map<string, Set<number>>();
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  userCanWriteRepo: async (_token: string, repo: string, userId: number) =>
    pushers.get(repo)?.has(userId) ?? false,
}));

let env: Env;
beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace(runnerOrder: string | null = null) {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(
    env,
    cookie,
    "Acme",
    `acme-${crypto.randomUUID().slice(0, 8)}`,
  );
  await createDb(env.DB)
    .update(schema.workspace)
    .set({ runnerOrder })
    .where(eq(schema.workspace.id, workspace.id));
  return workspace.id;
}

const saved = JSON.stringify({ steps: [{ key: "machine" }, { key: "github" }] });

describe("resolveRunnerOrder", () => {
  test("without a saved order, the default order applies", async () => {
    const resolved = await resolveRunnerOrder(createDb(env.DB), await workspace());
    expect(resolved).toEqual({ order: DEFAULT_RUNNER_ORDER, scope: "workspace", stored: null });
  });

  test("a repository's jobs walk the workspace's order", async () => {
    const db = createDb(env.DB);
    const id = await workspace(saved);
    const forWorkspace = await resolveRunnerOrder(db, id);
    const forRepo = await resolveRunnerOrder(db, id, 42);
    expect(forRepo).toEqual(forWorkspace);
    expect(forRepo).toMatchObject({ order: JSON.parse(saved), scope: "workspace", stored: saved });
  });

  test("a repository with its own order walks it; others walk the workspace's", async () => {
    const db = createDb(env.DB);
    const id = await workspace(saved);
    const own = JSON.stringify({ steps: [{ key: "github" }] });
    await db.insert(schema.repoRunnerOrder).values({
      workspaceId: id,
      repositoryId: 42,
      repository: "acme/api",
      runnerOrder: own,
      updatedAt: new Date(),
    });
    expect(await resolveRunnerOrder(db, id, 42)).toEqual({
      order: JSON.parse(own),
      scope: "repository",
      stored: own,
    });
    expect(await resolveRunnerOrder(db, id, 43)).toMatchObject({
      scope: "workspace",
      stored: saved,
    });
    expect(await resolveRunnerOrder(db, id)).toMatchObject({ scope: "workspace", stored: saved });
  });

  test("an unreadable saved order falls back to the default", async () => {
    const resolved = await resolveRunnerOrder(createDb(env.DB), await workspace("{not json"));
    expect(resolved.order).toEqual(DEFAULT_RUNNER_ORDER);
  });
});

describe("jobRunnerOrder", () => {
  test("a router config's order wins over the repository's own; a name not kept is missing", async () => {
    const db = createDb(env.DB);
    const id = await workspace(saved);
    const lite = JSON.stringify({ steps: [{ key: "github" }] });
    await db.insert(schema.repoRunnerOrder).values({
      workspaceId: id,
      repositoryId: 42,
      repository: "acme/api",
      runnerOrder: saved,
      updatedAt: new Date(),
    });
    await db
      .insert(schema.routerConfig)
      .values({ workspaceId: id, name: "lite", runnerOrder: lite, updatedAt: new Date() });
    expect(await jobRunnerOrder(db, id, 42, "lite")).toEqual({
      order: JSON.parse(lite),
      scope: "router",
      stored: lite,
      name: "lite",
    });
    expect(await jobRunnerOrder(db, id, 42, "Lite")).toMatchObject({
      scope: "router",
      name: "lite",
    });
    expect(await jobRunnerOrder(db, id, 42, "free")).toEqual({ missing: "free" });
    expect(await jobRunnerOrder(db, id, 42, "free only!")).toEqual({ missing: "free only!" });
    expect(await jobRunnerOrder(db, id, 42)).toMatchObject({ scope: "repository" });
  });

  test("only our own workspaces can send a job to one Balance provider", async () => {
    const db = createDb(env.DB);
    const id = await workspace(saved);
    expect(await jobRunnerOrder(db, id, 42, "balance:mock")).toEqual({ missing: "balance:mock" });
    await db.update(schema.user).set({ role: "operator" });
    expect(await jobRunnerOrder(db, id, 42, " Balance:mock ")).toMatchObject({
      order: { steps: [{ key: "balance" }] },
      name: "balance:mock",
    });
    // Not a provider the Balance step can lease from.
    expect(await jobRunnerOrder(db, id, 42, "balance:depot")).toEqual({ missing: "balance:depot" });
  });
});

describe("presentRunnerOrder", () => {
  test("the default order's version is 'default'", async () => {
    expect(
      await presentRunnerOrder({ order: DEFAULT_RUNNER_ORDER, scope: "workspace", stored: null }),
    ).toEqual({
      order: DEFAULT_RUNNER_ORDER,
      scope: "workspace",
      isDefault: true,
      version: "default",
    });
  });

  test("a saved order's version changes with the order", async () => {
    const order = JSON.parse(saved);
    const a = await presentRunnerOrder({ order, scope: "workspace", stored: saved });
    const b = await presentRunnerOrder({
      order,
      scope: "workspace",
      stored: JSON.stringify({ steps: [{ key: "github" }] }),
    });
    expect(a).toMatchObject({ isDefault: false });
    expect(a.version).toMatch(/^[0-9a-f]{16}$/);
    expect(a.version).not.toBe(b.version);
    // The same steps as a repository's own order are a different version.
    const own = await presentRunnerOrder({ order, scope: "repository", stored: saved });
    expect(own.version).not.toBe(a.version);
    // So are a router config's, and each name's.
    const lite = await presentRunnerOrder({ order, scope: "router", stored: saved, name: "lite" });
    const free = await presentRunnerOrder({ order, scope: "router", stored: saved, name: "free" });
    expect(lite).toMatchObject({ scope: "router", name: "lite" });
    expect(new Set([a.version, own.version, lite.version, free.version]).size).toBe(4);
  });
});

describe("a repo's own order through the API", () => {
  const send = (path: string, cookie: string, method: string, body?: unknown) =>
    testing.call(env, path, cookie, body, method);

  async function setup() {
    const { cookie } = await testing.signIn(env);
    const { workspace, cookie: owner } = await testing.createWorkspace(
      env,
      cookie,
      "Repos",
      `repos-${crypto.randomUUID().slice(0, 8)}`,
    );
    const suffix = crypto.randomUUID().slice(0, 8);
    const repos = [
      { id: Math.floor(Math.random() * 1e9), fullName: `acme/api-${suffix}` },
      { id: Math.floor(Math.random() * 1e9), fullName: `acme/web-${suffix}` },
    ];
    await createDb(env.DB)
      .insert(schema.githubRepository)
      .values(
        repos.map((repo) => ({
          ...repo,
          installationId: workspace.installationId,
          private: true,
          githubStateAt: new Date(),
        })),
      );
    const order = (repo?: string) =>
      `/workspaces/${workspace.id}/runner-order${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`;
    return { workspace, owner, repos, order };
  }

  const events = async (workspaceId: string) =>
    (
      await env.DB.prepare(
        "select type, data from activity_event where workspace_id = ? and type like 'settings.runner_order%' order by id",
      )
        .bind(workspaceId)
        .all<{ type: string; data: string }>()
    ).results.map((row) => ({ type: row.type, data: JSON.parse(row.data) }));

  test("a repo gets its own order, keeps it through workspace changes, and goes back", async () => {
    const { workspace, owner, repos, order } = await setup();
    const [api, web] = repos;

    // Inherited: the workspace's order, in its scope.
    const inherited = (await (await send(order(api.fullName), owner, "GET")).json()) as {
      version: string;
    };
    expect(inherited).toMatchObject({
      order: DEFAULT_RUNNER_ORDER,
      scope: "workspace",
      repository: api.fullName,
      canEdit: true,
    });

    // Taking the workspace's steps as its own still saves them.
    const copied = await send(order(api.fullName.toUpperCase()), owner, "PUT", {
      ...DEFAULT_RUNNER_ORDER,
      version: inherited.version,
    });
    expect(copied.status).toBe(200);
    expect(await copied.json()).toMatchObject({ scope: "repository", repository: api.fullName });

    const steps = [{ key: "github" }];
    expect((await send(order(api.fullName), owner, "PUT", { steps })).status).toBe(200);
    // The workspace's order changes; the repo keeps its own, and the other repo follows.
    expect((await send(order(), owner, "PUT", { steps: [{ key: "machine" }] })).status).toBe(200);
    expect(await (await send(order(api.fullName), owner, "GET")).json()).toMatchObject({
      order: { steps },
      scope: "repository",
    });
    expect(await (await send(order(web.fullName), owner, "GET")).json()).toMatchObject({
      order: { steps: [{ key: "machine" }] },
      scope: "workspace",
    });
    expect(await (await send(order(), owner, "GET")).json()).toMatchObject({
      scope: "workspace",
      ownOrders: [{ repositoryId: api.id, repository: api.fullName }],
    });

    const back = await send(order(api.fullName), owner, "DELETE");
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({
      order: { steps: [{ key: "machine" }] },
      scope: "workspace",
      previous: { steps },
    });
    expect(await (await send(order(), owner, "GET")).json()).toMatchObject({ ownOrders: [] });
    // Again: nothing to remove, nothing logged.
    expect((await send(order(api.fullName), owner, "DELETE")).status).toBe(200);

    expect(await events(workspace.id)).toEqual([
      {
        type: "settings.runner_order",
        data: expect.objectContaining({
          repository: api.fullName,
          steps: DEFAULT_RUNNER_ORDER.steps,
        }),
      },
      {
        type: "settings.runner_order",
        data: expect.objectContaining({ repository: api.fullName, steps }),
      },
      {
        type: "settings.runner_order",
        data: expect.not.objectContaining({ repository: expect.anything() }),
      },
      {
        type: "settings.runner_order_removed",
        data: expect.objectContaining({ repository: api.fullName }),
      },
    ]);
  });

  test("anyone who can push to a repo may set its order, but not the workspace's", async () => {
    const { workspace, repos, order } = await setup();
    const [api, web] = repos;
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    pushers.set(api.fullName, new Set([member.githubId]));
    const steps = [{ key: "github" }];
    const read = async (repo: string) =>
      ((await (await send(order(repo), member.cookie, "GET")).json()) as { canEdit: boolean })
        .canEdit;
    expect(await read(api.fullName)).toBe(true);
    expect(await read(web.fullName)).toBe(false);

    expect((await send(order(api.fullName), member.cookie, "PUT", { steps })).status).toBe(200);
    expect((await send(order(api.fullName), member.cookie, "DELETE")).status).toBe(200);
    const refused = await send(order(web.fullName), member.cookie, "PUT", { steps });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect((await send(order(web.fullName), member.cookie, "DELETE")).status).toBe(403);
    expect((await send(order(), member.cookie, "PUT", { steps })).status).toBe(403);
  });

  test("a cap or rule the provider doesn't take is refused, not dropped", async () => {
    const { workspace, owner, repos, order } = await setup();
    for (const [path, steps, field] of [
      [order(), [{ key: "depot", limit: { percent: 80 } }], "limit"],
      [order(repos[0].fullName), [{ key: "machine", spendLimit: { usd: 5 } }], "spendLimit"],
      [order(), [{ key: "github", runners: "personal" }], "runners"],
      [order(), [{ key: "machine", maxWait: { minutes: 10 } }], "maxWait"],
    ] as const) {
      const refused = await send(path, owner, "PUT", { steps });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: {
          code: "RUNNER_ORDER_INVALID",
          details: { issues: [{ path: ["steps", 0, field] }] },
        },
      });
    }
    const tooLong = [{ key: "github", maxWait: { minutes: 90 } }];
    expect((await send(order(), owner, "PUT", { steps: tooLong })).status).toBe(400);
    expect(await events(workspace.id)).toEqual([]);
    // What each provider takes still saves.
    const steps = [
      { key: "machine", runners: "personal" },
      { key: "github", limit: { percent: 80 }, maxWait: { minutes: 10 } },
      { key: "depot" },
    ];
    const saved = await send(order(), owner, "PUT", { steps });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ order: { steps } });
  });

  test("Balance can only be added with the workspace's flag, and an order that has it still saves", async () => {
    const { owner, order } = await setup();
    const steps = [{ key: "balance" }, { key: "github" }];
    const refused = await send(order(), owner, "PUT", { steps });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "RUNNER_ORDER_INVALID" } });
    // On for operators or one person isn't enough: the Router asks for the workspace.
    env.FLAGS = {
      getBooleanValue: async (_key: string, _fallback: boolean, context: object) =>
        "userId" in context,
    } as never;
    try {
      expect((await send(order(), owner, "PUT", { steps })).status).toBe(400);
    } finally {
      delete env.FLAGS;
    }
    env.FLAGS_ALL_ON = "on";
    try {
      // Its providers have no step of their own, with the flag or without it.
      const own = await send(order(), owner, "PUT", { steps: [{ key: "mock" }] });
      expect(own.status).toBe(400);
      expect((await send(order(), owner, "PUT", { steps })).status).toBe(200);
    } finally {
      delete env.FLAGS_ALL_ON;
    }
    expect((await send(order(), owner, "PUT", { steps: steps.toReversed() })).status).toBe(200);
  });

  test("a repo outside the workspace is not found, and a DELETE must name one", async () => {
    const { owner, order } = await setup();
    expect((await send(order("someone/else"), owner, "GET")).status).toBe(404);
    expect(
      (await send(order("someone/else"), owner, "PUT", { steps: [{ key: "github" }] })).status,
    ).toBe(404);
    expect((await send(order(), owner, "DELETE")).status).toBe(400);
  });
});

describe("router configs through the API", () => {
  const send = (path: string, cookie: string, method: string, body?: unknown) =>
    testing.call(env, path, cookie, body, method);

  test("an owner adds, changes and removes a router config; members read it", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace, cookie: owner } = await testing.createWorkspace(
      env,
      cookie,
      "Named",
      `named-${crypto.randomUUID().slice(0, 8)}`,
    );
    const order = (name?: string) =>
      `/workspaces/${workspace.id}/runner-order${name ? `?router=${encodeURIComponent(name)}` : ""}`;
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const steps = [{ key: "github" }];

    expect((await send(order("lite"), owner, "GET")).status).toBe(404);
    // A stale version for an order that doesn't exist yet is refused; "new" or none saves.
    expect((await send(order("lite"), owner, "PUT", { steps, version: "abc" })).status).toBe(409);
    const added = await send(order("Lite"), owner, "PUT", { steps, version: "new" });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ scope: "router", name: "lite", previous: null });

    const read = (await (await send(order("lite"), member.cookie, "GET")).json()) as {
      version: string;
      canEdit: boolean;
    };
    expect(read).toMatchObject({ order: { steps }, scope: "router", name: "lite", canEdit: false });
    expect(await (await send(order(), member.cookie, "GET")).json()).toMatchObject({
      routerConfigs: [{ name: "lite", order: { steps } }],
    });
    // Members can't change it; an owner can, from the version read.
    expect((await send(order("lite"), member.cookie, "PUT", { steps })).status).toBe(403);
    const changed = await send(order("lite"), owner, "PUT", {
      steps: [{ key: "machine" }],
      version: read.version,
    });
    expect(await changed.json()).toMatchObject({ previous: { steps } });

    expect((await send(order("Not a name"), owner, "GET")).status).toBe(400);
    expect((await send(`${order("lite")}&repo=a/b`, owner, "GET")).status).toBe(400);

    expect((await send(order("lite"), member.cookie, "DELETE")).status).toBe(403);
    const removed = await send(order("lite"), owner, "DELETE");
    expect(await removed.json()).toMatchObject({
      router: "lite",
      previous: { steps: [{ key: "machine" }] },
    });
    expect((await send(order("lite"), owner, "DELETE")).status).toBe(404);

    const events = (
      await env.DB.prepare(
        "select type, data from activity_event where workspace_id = ? and type like 'settings.runner_order%' order by id",
      )
        .bind(workspace.id)
        .all<{ type: string; data: string }>()
    ).results.map((row) => ({ type: row.type, data: JSON.parse(row.data) }));
    expect(events).toEqual([
      { type: "settings.runner_order", data: expect.objectContaining({ router: "lite", steps }) },
      { type: "settings.runner_order", data: expect.objectContaining({ router: "lite" }) },
      { type: "settings.runner_order_removed", data: expect.objectContaining({ router: "lite" }) },
    ]);
  });

  test("an owner renames a router config, and its old names keep working", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace, cookie: owner } = await testing.createWorkspace(
      env,
      cookie,
      "Renamed",
      `renamed-${crypto.randomUUID().slice(0, 8)}`,
    );
    const id = workspace.id;
    const db = createDb(env.DB);
    const order = (name: string) => `/workspaces/${id}/runner-order?router=${name}`;
    const rename = (from: string, to: unknown, jar = owner) =>
      send(order(from), jar, "PATCH", { name: to });
    const member = await testing.joinWorkspace(env, id, "member");
    const steps = [{ key: "github" }];
    for (const name of ["lite", "heavy"]) await send(order(name), owner, "PUT", { steps });

    expect((await rename("lite", "free", member.cookie)).status).toBe(403);
    expect((await rename("lite", "Not a name")).status).toBe(400);
    expect((await rename("lite", "heavy")).status).toBe(400);
    expect((await rename("gone", "free")).status).toBe(404);

    const renamed = await rename("lite", "free");
    expect(await renamed.json()).toEqual({ router: "free", previous: "lite" });
    // Its name then is one of its old ones too, after another rename.
    expect((await rename("lite", "cheap")).status).toBe(200);
    for (const name of ["lite", "free", "cheap"])
      expect(await jobRunnerOrder(db, id, 42, name)).toMatchObject({
        name: "cheap",
        order: { steps },
      });
    expect(await routerNames(db, id, "free")).toEqual(["cheap", "free", "lite"]);
    const listed = await send(`/workspaces/${id}/runner-order`, member.cookie, "GET");
    expect(await listed.json()).toMatchObject({
      routerConfigs: [
        { name: "cheap", oldNames: ["free", "lite"] },
        { name: "heavy", oldNames: [] },
      ],
    });

    // Nobody else can take an old name: a new config isn't made, another can't be renamed to it, and
    // saving it changes the one that had it.
    expect((await rename("heavy", "lite")).status).toBe(400);
    expect((await send(order("lite"), owner, "PUT", { steps, version: "new" })).status).toBe(409);
    const saved = await send(order("lite"), owner, "PUT", { steps: [{ key: "machine" }] });
    expect(await saved.json()).toMatchObject({ name: "cheap", previous: { steps } });
    // A save that read the config before it was renamed is refused, and doesn't bring the old name back.
    await expect(
      saveRouterConfig(db, id, "free", JSON.stringify({ steps }), "user", true),
    ).rejects.toMatchObject({ code: "RUNNER_ORDER_CHANGED" });
    expect(await jobRunnerOrder(db, id, 42, "free")).toMatchObject({
      name: "cheap",
      order: { steps: [{ key: "machine" }] },
    });

    // It can go back to one.
    expect((await rename("cheap", "lite")).status).toBe(200);
    expect(await routerNames(db, id, "lite")).toEqual(["lite", "cheap", "free"]);

    // Removing it, by any of its names, frees them all.
    expect(await (await send(order("free"), owner, "DELETE")).json()).toMatchObject({
      router: "lite",
    });
    for (const name of ["lite", "free", "cheap"])
      expect(await jobRunnerOrder(db, id, 42, name)).toEqual({ missing: name });
    expect((await rename("heavy", "free")).status).toBe(200);

    const { results } = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.router_renamed' order by id",
    )
      .bind(id)
      .all<{ data: string }>();
    expect(results.map(({ data }) => JSON.parse(data))).toMatchObject([
      { from: "lite", router: "free" },
      { from: "free", router: "cheap" },
      { from: "cheap", router: "lite" },
      { from: "heavy", router: "free" },
    ]);
  });
});

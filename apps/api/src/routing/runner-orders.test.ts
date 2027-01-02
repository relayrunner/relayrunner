import { readFileSync } from "node:fs";
import {
  DEFAULT_RUNNER_ORDER,
  FIRST_ROUTER_NAME,
  type RunnerOrder,
} from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  jobRunnerOrder,
  listRouterConfigs,
  presentRunnerOrder,
  renameRouter,
  resolveRunnerOrder,
  routerNames,
  saveRouterConfig,
  setDefaultRouter,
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
    expect(resolved).toEqual({
      order: DEFAULT_RUNNER_ORDER,
      scope: "workspace",
      stored: null,
      first: true,
    });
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

  /** An order a repo already had, as saved before router configs took their place. */
  const giveOwn = (
    workspaceId: string,
    repo: { id: number; fullName: string },
    steps: RunnerOrder["steps"],
  ) =>
    createDb(env.DB)
      .insert(schema.repoRunnerOrder)
      .values({
        workspaceId,
        repositoryId: repo.id,
        repository: repo.fullName,
        runnerOrder: JSON.stringify({ steps }),
        updatedAt: new Date(),
      });

  test("a repo on the workspace's order gets none of its own", async () => {
    const { workspace, owner, repos, order } = await setup();
    const path = order(repos[0].fullName);
    expect(await (await send(path, owner, "GET")).json()).toMatchObject({
      order: DEFAULT_RUNNER_ORDER,
      scope: "workspace",
      repository: repos[0].fullName,
      canEdit: false,
    });
    const refused = await send(path, owner, "PUT", { steps: [{ key: "github" }] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "INVALID_REQUEST", message: expect.stringContaining("router: lite") },
    });
    expect(await (await send(path, owner, "GET")).json()).toMatchObject({ scope: "workspace" });
    expect(await events(workspace.id)).toEqual([]);
  });

  test("a linked repo walks its router config, whose order changes for every repo on it", async () => {
    const { workspace, owner, repos, order } = await setup();
    const [api, web] = repos;
    const db = createDb(env.DB);
    const steps = [{ key: "github" as const }];
    await giveOwn(workspace.id, api, [{ key: "machine" }]);
    await db.insert(schema.routerConfig).values({
      workspaceId: workspace.id,
      name: "api",
      runnerOrder: JSON.stringify({ steps }),
      updatedAt: new Date(),
    });
    await db.insert(schema.repoRouter).values(
      repos.map((repo) => ({
        workspaceId: workspace.id,
        repositoryId: repo.id,
        repository: repo.fullName,
        router: "api",
      })),
    );

    // The link wins over the order it replaced.
    const read = (await (await send(order(api.fullName), owner, "GET")).json()) as {
      version: string;
    };
    expect(read).toMatchObject({
      order: { steps },
      scope: "repository",
      router: "api",
      canEdit: true,
    });
    expect(await jobRunnerOrder(db, workspace.id, api.id)).toMatchObject({ name: "api" });
    expect(await (await send(order(), owner, "GET")).json()).toMatchObject({
      ownOrders: [
        { repositoryId: api.id, repository: api.fullName, router: "api" },
        { repositoryId: web.id, repository: web.fullName, router: "api" },
      ],
    });

    // An older CLI saves it by the repo's name. Someone who can only push to the repo can't.
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    pushers.set(api.fullName, new Set([member.githubId]));
    const next = { steps: [{ key: "depot" }], version: read.version };
    expect((await send(order(api.fullName), member.cookie, "PUT", next)).status).toBe(403);
    const saved = await send(order(api.fullName), owner, "PUT", next);
    expect(await saved.json()).toMatchObject({ scope: "repository", router: "api" });
    expect(await resolveRunnerOrder(db, workspace.id, web.id)).toMatchObject({
      order: { steps: next.steps },
    });

    // The config stays while a repo uses it. A repo taken off it walks the workspace's order, not
    // the one it had before.
    const config = `/workspaces/${workspace.id}/runner-order?router=api`;
    const kept = await send(config, owner, "DELETE");
    expect(kept.status).toBe(400);
    expect(await kept.json()).toMatchObject({
      error: { message: expect.stringContaining(api.fullName) },
    });
    for (const repo of repos)
      expect(await (await send(order(repo.fullName), owner, "DELETE")).json()).toMatchObject({
        scope: "workspace",
        previous: { steps: next.steps },
      });
    expect(await resolveRunnerOrder(db, workspace.id, api.id)).toMatchObject({
      scope: "workspace",
    });
    expect((await send(config, owner, "DELETE")).status).toBe(200);
  });

  test("the migration turns each repo's order into a named router config, and shares equal ones", async () => {
    const { workspace, owner } = await setup();
    const db = createDb(env.DB);
    const spendLimit = { usd: 10 };
    const limit = { percent: 100 };
    const off = { skipped: true as const };
    const orders: [name: string | undefined, RunnerOrder["steps"]][] = [
      ["self-hosted-only", [{ key: "machine" }, { key: "github", ...off }]],
      ["github-only", [{ key: "github" }]],
      [
        "boat-backup",
        [{ key: "depot", ...off }, { key: "machine" }, { key: "github" }, { key: "boat" }],
      ],
      ["github-backup", [{ key: "machine" }, { key: "github" }]],
      [
        "self-hosted-first",
        [
          { key: "machine", runners: "shared" },
          { key: "machine", runners: "personal" },
          { key: "blacksmith" },
        ],
      ],
      [
        "github-first-capped",
        [{ key: "github" }, { key: "machine" }, { key: "depot", spendLimit }],
      ],
      ["github-first", [{ key: "github" }, { key: "machine" }]],
      ["github-first-3", [{ key: "github" }, { key: "machine" }, { key: "boat", spendLimit }]],
      [
        "cloud-only",
        [
          { key: "github", limit },
          { key: "blacksmith", spendLimit },
        ],
      ],
      [
        "free-clouds",
        [
          { key: "groundbox", limit },
          { key: "checklane", limit },
        ],
      ],
      ["avrea-first", [{ key: "avrea", limit }, { key: "runloft" }]],
      ["github-only", [{ key: "github" }]],
      // A config already has this one's order.
      ["mine", [{ key: "boat" }]],
      // And these would take a name that's in use, so they keep their own.
      [undefined, [{ key: "depot" }]],
      [undefined, [{ key: "runloft" }, { key: "machine" }]],
    ];
    for (const [i, [, steps]] of orders.entries())
      await giveOwn(workspace.id, { id: i + 1, fullName: `acme/repo-${i}` }, steps);
    const config = { workspaceId: workspace.id, updatedAt: new Date() };
    await db.insert(schema.routerConfig).values([
      { ...config, name: "depot-only", runnerOrder: "{}" },
      { ...config, name: "runloft-first", runnerOrder: "{}" },
      { ...config, name: "mine", runnerOrder: JSON.stringify({ steps: [{ key: "boat" }] }) },
    ]);
    const read = () =>
      Promise.all(orders.map((_, i) => resolveRunnerOrder(db, workspace.id, i + 1)));
    const before = await read();

    const sql = readFileSync(
      new URL("../../migrations/20270123000000_repo_router.sql", import.meta.url),
      "utf8",
    );
    for (const statement of sql.split("--> statement-breakpoint").slice(1))
      await env.DB.prepare(statement).run();

    const after = await read();
    expect(after.map(({ name }) => name)).toEqual(orders.map(([name]) => name));
    expect(after.map(({ order }) => order)).toEqual(before.map(({ order }) => order));
    expect(await listRouterConfigs(db, workspace.id)).toHaveLength(14);

    // A rename keeps the repos on it.
    const path = `/workspaces/${workspace.id}/runner-order?router=github-only`;
    expect((await send(path, owner, "PATCH", { name: "free" })).status).toBe(200);
    expect(await resolveRunnerOrder(db, workspace.id, 2)).toMatchObject({ name: "free" });
    expect(await resolveRunnerOrder(db, workspace.id, 12)).toMatchObject({ name: "free" });
  });

  test("before the migration has run, repos walk the orders they have", async () => {
    const { workspace, owner, repos, order } = await setup();
    await giveOwn(workspace.id, repos[0], [{ key: "github" }]);
    await env.DB.prepare("alter table repo_router rename to repo_router_later").run();
    try {
      expect(await (await send(order(repos[0].fullName), owner, "GET")).json()).toMatchObject({
        order: { steps: [{ key: "github" }] },
        scope: "repository",
      });
      expect(await (await send(order(), owner, "GET")).json()).toMatchObject({
        ownOrders: [{ repository: repos[0].fullName }],
      });
      expect((await send(order(repos[0].fullName), owner, "DELETE")).status).toBe(200);
    } finally {
      await env.DB.prepare("alter table repo_router_later rename to repo_router").run();
    }
  });

  test("anyone who can push to a repo may change an order it still has, but not the workspace's", async () => {
    const { workspace, repos, order } = await setup();
    const [api, web] = repos;
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    pushers.set(api.fullName, new Set([member.githubId]));
    for (const repo of repos) await giveOwn(workspace.id, repo, [{ key: "machine" }]);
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
    await giveOwn(workspace.id, repos[0], [{ key: "github" }]);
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

  test("an owner renames a router config, and its old name stops working", async () => {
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
    expect(await jobRunnerOrder(db, id, 42, "free")).toMatchObject({
      name: "free",
      order: { steps },
    });
    expect(await jobRunnerOrder(db, id, 42, "lite")).toEqual({ missing: "lite" });
    const listed = await send(`/workspaces/${id}/runner-order`, member.cookie, "GET");
    expect(await listed.json()).toMatchObject({
      routerConfigs: [{ name: "free" }, { name: "heavy" }],
    });

    // A save that read the config before it was renamed is refused, and doesn't bring the old name back.
    await expect(
      saveRouterConfig(db, id, "lite", JSON.stringify({ steps }), "user", true),
    ).rejects.toMatchObject({ code: "RUNNER_ORDER_CHANGED" });
    expect(await jobRunnerOrder(db, id, 42, "lite")).toEqual({ missing: "lite" });

    // The old name is free for another one.
    expect((await rename("heavy", "lite")).status).toBe(200);

    const { results } = await env.DB.prepare(
      "select data from activity_event where workspace_id = ? and type = 'settings.router_renamed' order by id",
    )
      .bind(id)
      .all<{ data: string }>();
    expect(results.map(({ data }) => JSON.parse(data))).toMatchObject([
      { from: "lite", router: "free" },
      { from: "heavy", router: "lite" },
    ]);
  });

  test("an owner picks the default router, which jobs walk when their relay names none", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace, cookie: owner } = await testing.createWorkspace(
      env,
      cookie,
      "Default",
      `default-${crypto.randomUUID().slice(0, 8)}`,
    );
    const id = workspace.id;
    const db = createDb(env.DB);
    const order = (name?: string) =>
      `/workspaces/${id}/runner-order${name ? `?router=${name}` : ""}`;
    const read = async (name?: string) => (await send(order(name), owner, "GET")).json();
    const change = (name: string, body: unknown, jar = owner) =>
      send(order(name), jar, "PATCH", body);
    const makeDefault = { makeDefault: true };
    const member = await testing.joinWorkspace(env, id, "member");
    const first = [{ key: "machine" }];
    const lite = [{ key: "github" }];
    await send(order(), owner, "PUT", { steps: first });
    await send(order("lite"), owner, "PUT", { steps: lite });

    // The first router has a name from the start, and is the default.
    const start = (await read()) as { version: string };
    expect(start).toMatchObject({
      order: { steps: first },
      defaultRouter: FIRST_ROUTER_NAME,
      firstRouter: FIRST_ROUTER_NAME,
      routers: [{ name: FIRST_ROUTER_NAME, order: { steps: first } }, { name: "lite" }],
    });
    expect(await read(FIRST_ROUTER_NAME)).toMatchObject({
      name: FIRST_ROUTER_NAME,
      order: { steps: first },
      version: start.version,
    });
    expect(await jobRunnerOrder(db, id, 42, FIRST_ROUTER_NAME)).toMatchObject({
      name: FIRST_ROUTER_NAME,
      order: { steps: first },
    });
    expect((await send(order(FIRST_ROUTER_NAME), owner, "DELETE")).status).toBe(400);
    expect((await change("lite", { name: FIRST_ROUTER_NAME })).status).toBe(400);

    expect((await change("lite", makeDefault, member.cookie)).status).toBe(403);
    expect((await change("gone", makeDefault)).status).toBe(404);
    expect((await change("lite", { ...makeDefault, name: "free" })).status).toBe(400);
    const made = await change("lite", makeDefault);
    expect(await made.json()).toEqual({ router: "lite", previous: FIRST_ROUTER_NAME });
    expect(await resolveRunnerOrder(db, id, 42)).toMatchObject({
      name: "lite",
      order: { steps: lite },
      scope: "workspace",
    });
    expect(await read()).toMatchObject({
      order: { steps: lite },
      defaultRouter: "lite",
      version: ((await read("lite")) as { version: string }).version,
    });
    // The first router keeps its order, and can't go. Nor can the default.
    expect(await read(FIRST_ROUTER_NAME)).toMatchObject({ order: { steps: first } });
    for (const name of ["lite", FIRST_ROUTER_NAME])
      expect((await send(order(name), owner, "DELETE")).status).toBe(400);

    // Saving without a name changes the default router, and only that one.
    const steps = [{ key: "github" }, { key: "machine" }];
    expect((await send(order(), owner, "PUT", { steps })).status).toBe(200);
    expect(await read("lite")).toMatchObject({ order: { steps } });
    expect(await read(FIRST_ROUTER_NAME)).toMatchObject({ order: { steps: first } });

    // Both keep their part under another name.
    expect((await change("lite", { name: "light" })).status).toBe(200);
    expect((await change(FIRST_ROUTER_NAME, { name: "usual" })).status).toBe(200);
    expect(await read()).toMatchObject({
      defaultRouter: "light",
      firstRouter: "usual",
      routers: [{ name: "usual" }, { name: "light" }],
    });
    expect(await jobRunnerOrder(db, id, 42, FIRST_ROUTER_NAME)).toEqual({
      missing: FIRST_ROUTER_NAME,
    });
    expect((await send(order("usual"), owner, "PUT", { steps: lite })).status).toBe(200);
    expect(await read("usual")).toMatchObject({ order: { steps: lite } });

    await change("usual", makeDefault);
    expect(await resolveRunnerOrder(db, id)).toMatchObject({ first: true, order: { steps: lite } });
    expect((await send(order("light"), owner, "DELETE")).status).toBe(200);
  });

  test("keeps both picks: another default, and the first router's new name", async () => {
    const id = await workspace(saved);
    const db = createDb(env.DB);
    const [{ id: userId } = { id: "" }] = await db.select({ id: schema.user.id }).from(schema.user);
    await saveRouterConfig(db, id, "light", saved, userId, false);
    await setDefaultRouter(db, id, "light", false);
    await renameRouter(db, id, FIRST_ROUTER_NAME, "usual", userId);
    await renameRouter(db, id, "light", "lighter", userId);
    expect(await routerNames(db, id)).toEqual({ first: "usual", default: "lighter" });
    await setDefaultRouter(db, id, "usual", true);
    expect(await routerNames(db, id)).toEqual({ first: "usual", default: "usual" });
  });

  test("before the default router's migration has run, the first router is the default", async () => {
    const id = await workspace(saved);
    const db = createDb(env.DB);
    await env.DB.prepare("alter table workspace_router rename to workspace_router_later").run();
    try {
      expect(await resolveRunnerOrder(db, id, 42)).toMatchObject({ first: true, stored: saved });
      expect(await jobRunnerOrder(db, id, 42, FIRST_ROUTER_NAME)).toMatchObject({ first: true });
    } finally {
      await env.DB.prepare("alter table workspace_router_later rename to workspace_router").run();
    }
  });
});

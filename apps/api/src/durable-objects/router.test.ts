import { FIRST_ROUTER_NAME, relayInputs } from "@relayrunner/runner-order";
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { monthOf } from "../providers/prices/provider-spend.ts";
import { createTestEnv } from "../testing.ts";
import { createDb, schema } from "../db/index.ts";
import { ProviderBusyError } from "../providers/connections/billing/types.ts";
import type { GroundboxAccount } from "../providers/connections/billing/groundbox.ts";
import { sealToken } from "../providers/connections/provider-tokens.ts";
import { avrea } from "../providers/limits/avrea.ts";
import { bead, type BeadAccount } from "../providers/limits/bead.ts";
import { beam } from "../providers/limits/beam.ts";
import { boat } from "../providers/limits/boat.ts";
import { groundbox } from "../providers/limits/groundbox.ts";
import { PROVIDER_LIMITS } from "../providers/limits/index.ts";
import { jog } from "../providers/limits/jog.ts";
import { quietrobot } from "../providers/limits/quietrobot.ts";
import { runloft } from "../providers/limits/runloft.ts";
import type { AccountLimits } from "../providers/limits/types.ts";
import { forgetCatalog } from "../providers/catalog/provider-catalog.ts";
import { saveProviderApiSettings } from "../providers/connections/provider-api-config.ts";
import { memoryState } from "./test-state.ts";
import { outlastOverload } from "../db/retry.ts";
import { overloadedD1 } from "../testing-d1.ts";

// GitHub reads the Router makes itself: tests that need them set the answers.
const github = vi.hoisted(() => ({
  userCanReadRepo: vi.fn(),
  listRunners: vi.fn(),
  addRunnerLabels: vi.fn(),
  orgAppSlugs: vi.fn(),
  jobStatus: vi.fn(),
}));
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
  orgAppSlugs: github.orgAppSlugs,
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: github.jobStatus,
}));
vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  userCanReadRepo: github.userCanReadRepo,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  listRunners: github.listRunners,
  addRunnerLabels: github.addRunnerLabels,
}));

const { Router } = await import("./router.ts");
const { GitHubRateLimitError } = await import("../github/github-api.ts");

const owner = { id: 500, login: "leonel" };
const job = (runId: number) => ({
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 1,
  repo: "leonel/cabal",
  runId,
  private: true,
  ...relayInputs({ machine: ["self-hosted"] }),
  startedBy: owner,
  triggeredBy: owner,
});
const queued = (runId: number, jobId: number) => ({ jobId, repositoryId: 1, runId });

describe("Router: jobs wait for a full machine", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let router: InstanceType<typeof Router>;
  // ci-runner: one slot, in use until a test frees it.
  let running: number;
  const run = vi.fn(async (_work: { route: Record<string, unknown> }) => "sent");
  const setWaiting = vi.fn(
    async (_workspaceId: string, _jobs: { repo: string; since: number }[]) => {},
  );
  const spilled = vi.fn(async (_at: number) => {});
  const dropHold = vi.fn(async (_routeId: string) => {});
  const forgetSent = vi.fn(async (_routeId: string) => {});
  const stillSent = vi.fn(async (_routeId: string, _jobId: number) => true);
  const connecting = vi.fn(async (_routeId: string, _jobId: number) => false);
  // How many jobs the machine was told wait on it, in order.
  const counts = () => setWaiting.mock.calls.map(([workspace, jobs]) => [workspace, jobs.length]);

  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    running = 1;
    run.mockClear();
    setWaiting.mockClear();
    spilled.mockClear();
    const testEnv = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'leonel', 'User', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Leonel', 'l@example.com', true, ?1, ?1)`,
      "insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a1', '500', 'github', 'u1', ?1, ?1)",
      "insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, created_at, updated_at) values ('m1', 'w1', 'u1', 'ci-runner', 'linux', 'x64', 'hash', 'connect', 'only_me', ?1, ?1)",
    ])
      await testEnv.DB.prepare(sql).bind(now).run();
    env = {
      ...testEnv,
      PROVIDER_TOKEN_KEY: { get: async () => Buffer.alloc(32, 7).toString("base64") },
      MACHINE_LINK: {
        getByName: () => ({
          status: async () => ({
            online: true,
            state: running ? "busy" : "idle",
            connectedAt: now,
            slots: 1,
            running,
          }),
          reserve: async () => running < 1,
          run,
          setWaiting,
          spilled,
          dropHold,
          stillSent,
          connecting,
          forgetSent,
        }),
      },
    } as unknown as Env;
    state = memoryState();
    router = new Router(state.ctx as never, env);
  });

  // Saves a key for the provider's API.
  const connect = async (provider: string) =>
    createDb(env.DB)
      .insert(schema.providerConnection)
      .values({
        workspaceId: "w1",
        provider,
        token: await sealToken(env, "w1", provider, "made-up-key"),
        tokenHint: "-key",
        options: {},
      });

  test("routes a job from a caller deployed before the newest provider was added", async () => {
    const older = (runId: number, inputs: Parameters<typeof relayInputs>[0]) => {
      const { beam: _, ...rest } = { ...job(runId), ...relayInputs(inputs) };
      return rest as ReturnType<typeof job>;
    };
    expect(await router.route(older(1, { github: ["ubuntu-latest"] }))).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
    });
    // One with no labels at all is still refused with its reason.
    expect(await router.route(older(2, {}))).toMatchObject({
      runner: null,
      reason: expect.stringContaining("the relay sets no provider"),
    });
  });

  test("waits out a D1 overload when the alarm started the read a pick needs", async () => {
    await router.route({ ...job(1), ...relayInputs({ machine: ["self-hosted"] }) });
    vi.useFakeTimers();
    try {
      const endsAt = Date.now() + 20_000;
      const DB = overloadedD1(env.DB, () => endsAt);
      const slow = new Router(state.ctx as never, { ...env, DB });
      // The alarm sees to the job in line, with no relay of its own to answer.
      const alarm = slow.alarm().catch(() => {});
      const routed = slow.route({ ...job(2), ...relayInputs({ machine: ["self-hosted"] }) });
      const outcome = routed.catch((error: Error) => error.message);
      await vi.runAllTimersAsync();
      await alarm;
      expect(await outcome).toMatchObject({ waited: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test("waits out a D1 overload and holds one machine for the job", async () => {
    running = 0;
    vi.useFakeTimers();
    try {
      const endsAt = Date.now() + 20_000;
      const DB = overloadedD1(env.DB, () => endsAt);
      const slow = new Router(state.ctx as never, { ...env, DB });
      const routed = slow.route({ ...job(1), ...relayInputs({ machine: ["self-hosted"] }) });
      await vi.runAllTimersAsync();
      expect(await routed).toMatchObject({ step: "machine" });
      expect([...state.data.keys()].filter((key) => key.startsWith("route:"))).toHaveLength(1);
      expect(await slow.usage()).toMatchObject({ dayCount: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a pick that asks again", () => {
    const ask = (runId: number) => ({ ...job(runId), routeId: `00000000000${runId}` });
    const held = () => [...state.data.keys()].filter((key) => /^(route|wait):/.test(key));

    test("gets the answer it lost, even from a restarted Router", async () => {
      running = 0;
      const first = await router.route(ask(1));
      const restarted = new Router(state.ctx as never, env);
      expect(await restarted.route(ask(1))).toEqual(first);
      expect(held()).toHaveLength(1);
      expect(await restarted.usage()).toMatchObject({ dayCount: 1, monthRouted: 1 });
    });

    test("shares the answer still being worked out", async () => {
      running = 0;
      const [first, second] = await Promise.all([router.route(ask(1)), router.route(ask(1))]);
      expect(second).toEqual(first);
      expect(held()).toHaveLength(1);
    });

    // Cut off after it took its machine or its place in line, with no answer kept.
    test.each([
      ["machine", 0],
      ["place in line", 1],
    ])("takes the same %s again after it was cut off, and counts once", async (_, busy) => {
      running = busy;
      const first = await router.route(ask(1));
      const before = held();
      state.data.set("asked:000000000001", { at: Date.now() });
      state.data.set("sandbox:relayrunner-e2b-2cpu-000000000001", { at: Date.now() });
      dropHold.mockClear();
      const restarted = new Router(state.ctx as never, env);
      expect(await restarted.route(ask(1))).toEqual(first);
      expect(held()).toEqual(before);
      expect([...state.data.keys()].some((key) => key.startsWith("sandbox:"))).toBe(false);
      expect(dropHold.mock.calls).toEqual(busy ? [] : [["000000000001"]]);
      expect(await restarted.usage()).toMatchObject({ dayCount: 1 });
    });

    test("isn't counted again each time it fails on the way", async () => {
      running = 0;
      const lost = new Router(
        state.ctx as never,
        {
          ...env,
          MACHINE_LINK: {
            getByName: () => ({
              status: async () => {
                throw new Error("internal error; reference = abc123");
              },
              setWaiting,
            }),
          },
        } as unknown as Env,
      );
      for (let tries = 0; tries < 3; tries++)
        await expect(lost.route(ask(1))).rejects.toThrow("internal error");
      expect(await router.route(ask(1))).toMatchObject({ step: "machine" });
      expect(await router.usage()).toMatchObject({ dayCount: 1, monthCount: 1 });
    });

    test("old answers are cleared out", async () => {
      await router.route(ask(1));
      vi.useFakeTimers({ now: Date.now() + 60 * 60_000 });
      try {
        await router.route(ask(2));
        const kept = [...state.data.keys()].filter((key) => key.startsWith("asked:"));
        expect(kept).toEqual(["asked:000000000002"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("the Balance step", () => {
    const route = vi.fn();
    const hosted = { ...job(1), ...relayInputs({ github: ["ubuntu-latest"] }), cpus: 4 };
    const balanceRouter = (flag: "on" | "off" = "on") =>
      new Router(
        state.ctx as never,
        {
          ...env,
          MOCK_PROVIDER_API_URL: "https://mock.example.com",
          MOCK_PROVIDER_API_KEY: "test-key",
          PROVIDER_RUNNER: { getByName: () => ({ route }) },
          FLAGS_ALL_ON: flag,
        } as unknown as Env,
      );
    const github = (reason: object) => ({
      step: "github",
      skipped: [{ key: "balance", ...reason }],
    });
    beforeEach(async () => {
      route.mockReset().mockResolvedValue({ ok: true });
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "balance" }, { key: "github" }] }))
        .run();
      await env.DB.prepare(
        "insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, created_at) values ('c1', 'w1', 10, 5000000, 'stripe', 'pi_1', ?1)",
      )
        .bind(Date.now())
        .run();
    });

    test("takes a job on one of its providers, whatever the relay's inputs", async () => {
      const decision = await balanceRouter().route(hosted);
      expect(decision).toMatchObject({ step: "balance", skipped: [] });
      expect(decision.runner).toMatch(/^relayrunner-mock-4cpu-[0-9a-f]{12}$/);
      expect(route).toHaveBeenCalledWith(expect.objectContaining({ provider: "mock", cpus: 4 }));
    });

    test("tries the providers whose Balance switch is on, before the mock", async () => {
      const db = createDb(env.DB);
      const base = { labels: "x", prefixes: [], updatedBy: "op", updatedAt: new Date() };
      const listing = { ...base, name: "Groundbox", summary: "Runners." };
      const switched = async (balanceMethodEnabled: boolean) => {
        await db
          .insert(schema.provider)
          .values({ ...listing, id: "groundbox", balanceMethodEnabled })
          .onConflictDoUpdate({ target: schema.provider.id, set: { balanceMethodEnabled } });
        forgetCatalog();
      };
      const asked = () => route.mock.calls.map(([lease]) => lease.provider);
      try {
        // On, but no key saved: passed over.
        await switched(true);
        await balanceRouter().route(hosted);
        expect(asked()).toEqual(["mock"]);

        await saveProviderApiSettings(db, env, "groundbox", { apiKey: "gbx_test" }, "op");
        route.mockClear().mockResolvedValueOnce({ ok: false, refused: { outcome: "full" } });
        expect((await balanceRouter().route({ ...hosted, runId: 2 })).runner).toMatch(
          /^relayrunner-mock-4cpu-/,
        );
        expect(asked()).toEqual(["groundbox", "mock"]);

        await switched(false);
        route.mockClear();
        await balanceRouter().route({ ...hosted, runId: 3 });
        expect(asked()).toEqual(["mock"]);
      } finally {
        forgetCatalog();
      }
    });

    test("sends a test job only to the provider it names, whatever its switch says", async () => {
      const db = createDb(env.DB);
      await saveProviderApiSettings(db, env, "groundbox", { apiKey: "gbx_test" }, "op");
      const ask = (runId: number) =>
        balanceRouter("off").route({ ...hosted, runId, router: "balance:groundbox" });
      // Its one member isn't an operator.
      await db
        .insert(schema.user)
        .values({ id: "tester", name: "Tess", email: "tess@example.com" });
      await db
        .insert(schema.workspaceMember)
        .values({ id: "m-tester", workspaceId: "w1", userId: "tester", createdAt: new Date() });
      expect(await ask(2)).toMatchObject({ runner: null, router: "balance:groundbox" });
      expect(route).not.toHaveBeenCalled();

      await db.update(schema.user).set({ role: "operator" });
      const decision = await ask(3);
      expect(decision).toMatchObject({ step: "balance", skipped: [] });
      expect(decision.runner).toMatch(/^relayrunner-groundbox-4cpu-/);
      expect(route).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ provider: "groundbox", only: true }),
      );

      const refused = { outcome: "full", code: "no_room" };
      route.mockClear().mockResolvedValue({ ok: false, refused });
      expect(await ask(4)).toMatchObject({
        runner: null,
        skipped: [{ key: "balance", reason: "provider_refused", refused }],
      });
      expect(route).toHaveBeenCalledOnce();
    });

    test("is skipped without the workspace's flag, even when it's saved in the order", async () => {
      expect(await balanceRouter("off").route(hosted)).toMatchObject(
        github({ reason: "not_configured" }),
      );
      expect(route).not.toHaveBeenCalled();
    });

    test("passes a job on when its provider refuses or the balance is empty", async () => {
      const refused = { outcome: "full", code: "no_room" };
      route.mockResolvedValue({ ok: false, refused });
      expect(await balanceRouter().route(hosted)).toMatchObject(
        github({ reason: "provider_refused", refused }),
      );
      route.mockClear();
      await env.DB.prepare("delete from balance_credit").run();
      expect(await balanceRouter().route(hosted)).toMatchObject(
        github({ reason: "provider_refused", refused: { outcome: "balance_low" } }),
      );
      expect(route).not.toHaveBeenCalled();
    });

    test("takes a matrix's legs one by one, and passes on the ones that don't fit", async () => {
      const refused = { outcome: "full", code: "no_room" };
      const ok = { ok: true };
      route.mockResolvedValue({ ok: false, refused }).mockResolvedValueOnce(ok);
      route.mockResolvedValueOnce(ok);
      const router = balanceRouter();
      const legs = [];
      for (let leg = 0; leg < 4; leg++)
        legs.push(
          await router.route({ ...hosted, batch: true, ...(leg > 0 && { uncounted: true }) }),
        );
      const placed = { step: "balance", runner: expect.stringMatching(/^relayrunner-mock-4cpu-/) };
      const passed = github({ reason: "provider_refused", refused });
      expect(legs).toMatchObject([placed, placed, passed, passed]);
      expect(legs[0]!.runner).not.toBe(legs[1]!.runner);
    });

    test("never takes a public repo's job, a Mac job or one too big for it", async () => {
      for (const [change, reason] of [
        [{ private: false }, { reason: "public_repo" }],
        [{ platform: "macos" }, { reason: "no_size" }],
        [{ cpus: 64 }, { reason: "provider_refused", refused: { outcome: "cannot_serve" } }],
      ] as const)
        expect(await balanceRouter().route({ ...hosted, ...change })).toMatchObject(github(reason));
      expect(route).not.toHaveBeenCalled();
    });
  });

  test("past the workspace's relay limit, a job runs on GitHub-hosted and says why", async () => {
    const { setUsageLimits } = await import("../routing/usage-limits.ts");
    const { createDb } = await import("../db/index.ts");
    await setUsageLimits(createDb(env.DB), "w1", {
      minute: null,
      day: 1,
      jobsPerMonth: null,
      operatorId: "u1",
      reason: null,
    });
    running = 0;
    const both = {
      ...job(1),
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    };
    expect(await router.route(both)).toMatchObject({ step: "machine" });
    expect(await router.route({ ...both, runId: 2 })).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ key: "machine", reason: "usage_limit", usage: { window: "day", limit: 1 } }],
      notInOrder: [],
    });
    expect(await router.usage()).toMatchObject({ dayCount: 2 });
    const [issue] = await env.DB.prepare("select key, kind from health_issue")
      .all()
      .then((r) => r.results);
    expect(issue).toEqual({ key: "usage-limit:w1", kind: "usage-limit" });
  });

  test("past the paid plan's soft daily limit, a job still runs on its usual step", async () => {
    const { setWorkspacePlan } = await import("../workspace-plan.ts");
    const { createDb } = await import("../db/index.ts");
    await setWorkspacePlan(createDb(env.DB), "w1", {
      plan: "paid",
      endsAt: null,
      operatorId: null,
      reason: null,
    });
    const day = new Date().toISOString().slice(0, 10);
    await state.ctx.storage.put("usage", { minute: 0, minuteCount: 0, day, dayCount: 25_000 });
    running = 0;
    expect(await router.route(job(1))).toMatchObject({ step: "machine" });
    expect(await router.usage()).toMatchObject({ dayCount: 25_001, softLimitedDay: day });
    expect(await router.usage()).not.toHaveProperty("limitedDay");
    // The workspace isn't told its jobs were held back, since they weren't.
    const issues = await env.DB.prepare("select key from health_issue").all();
    expect(issues.results).toEqual([]);
  });

  describe("a GitHub-hosted step with a longest wait", () => {
    const hosted = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ github: ["ubuntu-latest"], depot: ["depot-ubuntu-24.04"] }),
    });
    beforeEach(async () => {
      const steps = [{ key: "github", maxWait: { minutes: 10 } }, { key: "depot" }];
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps }))
        .run();
    });
    // Jobs GitHub has had for `minutes`, in `status`.
    const jobsWaiting = async (count: number, minutes: number, status = "queued") => {
      for (let i = 0; i < count; i++)
        await env.DB.prepare(
          "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (?1, 7, 1, 'leonel/cabal', 900, 1, 'job', 'test', '[\"ubuntu-24.04\"]', 'abc', ?2, ?3, ?3, ?3)",
        )
          .bind(1_000 + i + minutes * 100, status, Date.now() - minutes * 60_000)
          .run();
    };

    test("sends new jobs to the next step while the account's jobs wait there", async () => {
      await jobsWaiting(3, 12);
      expect(await router.route(hosted(1))).toMatchObject({
        runner: "depot-ubuntu-24.04",
        skipped: [{ key: "github", reason: "backed_up", backlog: { jobs: 3, minutes: 10 } }],
      });
    });

    test("keeps taking jobs while few wait, or they wait for something else", async () => {
      await jobsWaiting(2, 12);
      await jobsWaiting(5, 3);
      await jobsWaiting(4, 20, "waiting");
      await jobsWaiting(4, 25, "in_progress");
      expect(await router.route(hosted(1))).toMatchObject({ step: "github", skipped: [] });
    });

    test("a job just let through by an approval hasn't waited yet", async () => {
      await jobsWaiting(3, 30);
      await env.DB.prepare("update workflow_job set updated_at = ?1").bind(Date.now()).run();
      expect(await router.route(hosted(1))).toMatchObject({ step: "github", skipped: [] });
    });

    test("a job it passes on doesn't use up the provider's trial for the repo", async () => {
      const steps = [{ key: "depot", maxWait: { minutes: 10 } }, { key: "github" }];
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps }))
        .run();
      await router.providerMissed("depot", 1, true, Date.now());
      const [[id, miss]] = [...(await state.ctx.storage.list({ prefix: "miss:" }))];
      const due = { ...(miss as object), retryAt: Date.now() - 1 };
      await state.ctx.storage.put(id, due);
      await jobsWaiting(3, 12);
      await env.DB.prepare("update workflow_job set labels = '[\"depot-ubuntu-24.04\"]'").run();
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "depot", reason: "provider_no_access" }],
      });
      expect(await state.ctx.storage.get(id)).toEqual(due);
    });

    test("takes jobs when the waits can't be read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await env.DB.prepare("alter table workflow_job rename to workflow_job_gone").run();
      expect(await router.route(hosted(1))).toMatchObject({ step: "github", skipped: [] });
    });
  });

  // Depot stands in for a provider with an entry in src/providers/limits.
  describe("a step at a provider with account limits", () => {
    const label = "depot-ubuntu-24.04-8";
    const hosted = (runId: number, github = ["ubuntu-latest"]) => ({
      ...job(runId),
      ...relayInputs({ depot: [label], github }),
    });
    const withoutAccount = vi.fn((): AccountLimits => ({}));
    const limited = (limits: AccountLimits) => withoutAccount.mockReturnValue(limits);
    const setOrder = (depot: object = {}) =>
      env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "depot", ...depot }, { key: "github" }] }))
        .run();
    const routeAtOnce = async (count: number) => {
      const ids = Array.from({ length: count }, (_, index) => index + 1);
      const sent = await Promise.all(ids.map((id) => router.route(hosted(id))));
      return sent.map((decision) => (decision.runner === null ? null : decision.step)).toSorted();
    };
    beforeEach(async () => {
      withoutAccount.mockReset();
      PROVIDER_LIMITS.depot = {
        reuseMs: 10_000,
        readAccount: async () => null,
        limitsFor: () => ({}),
        withoutAccount,
      };
      await setOrder();
    });
    afterEach(() => {
      delete PROVIDER_LIMITS.depot;
    });

    test("takes every job when nothing limits the account", async () => {
      limited({});
      expect(await routeAtOnce(3)).toEqual(["depot", "depot", "depot"]);
    });

    test("never takes a job the provider would hold", async () => {
      limited({ held: { reason: "no_credit" } });
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "depot", reason: "provider_held", held: { reason: "no_credit" } }],
      });
      expect(await router.route(hosted(2, []))).toMatchObject({ runner: null });
    });

    test("takes a job the provider would queue when no other step does", async () => {
      limited({ busy: { room: { cause: "size" } } });
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "depot", reason: "provider_full", room: { cause: "size" } }],
      });
      limited({ busy: { backlog: { jobs: 2, minutes: 5 } } });
      expect(await router.route(hosted(2))).toMatchObject({
        skipped: [{ key: "depot", reason: "backed_up", backlog: { jobs: 2, minutes: 5 } }],
      });
      expect(await router.route(hosted(3, []))).toMatchObject({ step: "depot" });
    });

    test("relays that ask at once share the room, whatever says it", async () => {
      limited({ rooms: [{ unit: "vcpus", limit: 30, used: 8 }] });
      expect(await routeAtOnce(4)).toEqual(["depot", "depot", "github", "github"]);
      expect(await router.route(hosted(5))).toMatchObject({
        skipped: [{ running: { used: 24, needs: 8, limit: 30, unit: "vcpus", plan: true } }],
      });
    });

    test("counts the account's jobs itself when the provider doesn't", async () => {
      limited({ rooms: [{ unit: "jobs", limit: 1 }] });
      expect(await routeAtOnce(3)).toEqual(["depot", "github", "github"]);
    });

    test("sets aside credit for each job", async () => {
      limited({ rooms: [{ unit: "usd", freeUsd: 1.6, totalUsd: 1.6, needsUsd: () => 0.75 }] });
      expect(await routeAtOnce(3)).toEqual(["depot", "depot", "github"]);
      expect(await router.route(hosted(4))).toMatchObject({
        skipped: [
          {
            reason: "provider_full",
            room: { cause: "credit", needsUsd: 0.75, freeUsd: expect.closeTo(0.1), totalUsd: 1.6 },
          },
        ],
      });
      // It fits once the others end.
      expect(await router.route(hosted(5, []))).toMatchObject({ step: "depot" });
    });

    test("doesn't count a job twice once the provider counts it", async () => {
      limited({ rooms: [{ unit: "jobs", limit: 2, used: 0 }] });
      await router.route(hosted(1));
      const seen = [{ runId: 1, label, seenAt: Date.now() + 1_000, done: false }];
      limited({ rooms: [{ unit: "jobs", limit: 2, used: 1 }], seen });
      expect(await router.route(hosted(2))).toMatchObject({ step: "depot" });
      expect(await router.route(hosted(3))).toMatchObject({ step: "github" });
    });

    test("holds a job to the step's limit and the account's together", async () => {
      await setOrder({ maxRunning: { jobs: 3 } });
      limited({ rooms: [{ unit: "vcpus", limit: 16, used: 8 }] });
      expect(await routeAtOnce(3)).toEqual(["depot", "github", "github"]);
    });

    test("the step's own limit can be the lower one", async () => {
      await setOrder({ maxRunning: { jobs: 1 } });
      limited({ rooms: [{ unit: "vcpus", limit: 64, used: 0 }] });
      expect(await routeAtOnce(3)).toEqual(["depot", "github", "github"]);
    });

    test("a full job count can't hide a plan too small for the job", async () => {
      limited({
        rooms: [
          { unit: "jobs", limit: 1, used: 1 },
          { unit: "vcpus", limit: 4, used: 4 },
        ],
      });
      expect(await router.route(hosted(1, []))).toMatchObject({ runner: null });
    });

    test("a recent repo miss can't make an oversized job a last resort", async () => {
      limited({ rooms: [{ unit: "vcpus", limit: 4, used: 0 }] });
      await router.providerMissed("depot", 1, false, Date.now());
      expect(await router.route(hosted(1, []))).toMatchObject({ runner: null });
    });

    test("a job bigger than all the account has isn't sent when the jobs can't be counted", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await env.DB.prepare("alter table job_timing rename to job_timing_gone").run();
      limited({ rooms: [{ unit: "vcpus", limit: 4 }] });
      expect(await router.route(hosted(1, []))).toMatchObject({
        runner: null,
        skipped: [
          { reason: "running_limit", running: { limit: 4, plan: true } },
          { reason: "not_configured" },
        ],
      });
      limited({ rooms: [{ unit: "vcpus", limit: 64 }] });
      expect(await router.route(hosted(2, []))).toMatchObject({ step: "depot" });
    });

    test("fails a job bigger than all the account has when nothing else takes it", async () => {
      await setOrder({ maxRunning: { vcpus: 4 } });
      limited({ rooms: [{ unit: "vcpus", limit: 4, used: 0 }] });
      expect(await router.route(hosted(1, []))).toMatchObject({ runner: null });
    });
  });

  // A job GitHub told us about `ago` ms ago, still going.
  const seen = (id: number, runId: number, label = "depot-ubuntu-24.04-4", ago = 0) =>
    env.DB.prepare(
      "insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, created_at, updated_at) values (?1, 7, 1, 'leonel/cabal', ?2, 1, 'test', ?3, ?4, ?4)",
    )
      .bind(id, runId, JSON.stringify([label]), Date.now() - ago)
      .run();

  describe("a Beam step", () => {
    const hosted = (runId: number, github = ["ubuntu-latest"]) => ({
      ...job(runId),
      ...relayInputs({ beam: ["beam-8vcpu-ubuntu-2404"], github }),
    });
    const account = {
      runners: { account: "leonel", paused: false, running: 1, limit: 100 },
      vcpus: { used: 8, limit: 30 },
      outOfCredit: false,
      jobs: [],
    };
    let readAccount: MockInstance<typeof beam.readAccount>;
    beforeEach(async () => {
      await connect("beam");
      readAccount = vi.spyOn(beam, "readAccount").mockResolvedValue(account);
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "beam" }, { key: "github" }] }))
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    // The provider sees one 4-vCPU job. The Router sees one 8-vCPU job. On a failed
    // refresh it switches to its own count at two minutes, keeping the plan across eviction.
    const cases = [];
    for (const jobs of [1, 2, 4])
      for (const vcpus of [8, 12, 28])
        for (const maxRunning of [{ jobs: 2 }, { jobs: 4 }, { vcpus: 16 }, { vcpus: 28 }])
          for (const age of [0, 119_999, 120_000, 600_000])
            for (const mode of ["matrix", "race"])
              cases.push({ jobs, vcpus, maxRunning, age, mode });

    const sweep = process.env.ROUTING_SWEEP === "1";
    test.each(
      sweep
        ? cases
        : cases.filter((c) => c.jobs === 4 && c.vcpus === 12 && c.maxRunning.jobs === 2),
    )(
      "$mode with $jobs runners, $vcpus vCPU, step $maxRunning and reading age $age ms",
      async ({ jobs, vcpus, maxRunning, age, mode }) => {
        const now = Date.UTC(2026, 6, 1, 12);
        vi.useFakeTimers({ now, toFake: ["Date"] });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const order = (limit: object) =>
            env.DB.prepare("update workspace set runner_order = ?1")
              .bind(
                JSON.stringify({ steps: [{ key: "beam", maxRunning: limit }, { key: "github" }] }),
              )
              .run();
          await seen(900, 900, "beam-8vcpu-ubuntu-2404", 60_000);
          readAccount.mockResolvedValue({
            ...account,
            runners: { ...account.runners, limit: jobs },
            vcpus: { used: 4, limit: vcpus },
          });
          // Save the plan without consuming any of its capacity.
          await order({ jobs: 1 });
          expect(await router.route(hosted(99))).toMatchObject({ step: "github" });
          await order(maxRunning);
          readAccount.mockRejectedValue(new Error("503"));
          vi.setSystemTime(now + age);
          if (age === 600_000) router = new Router(state.ctx as never, env);

          const matrix = mode === "matrix";
          const picks = Array.from({ length: 4 }, (_, i) => ({
            ...hosted(matrix ? 1 : i + 1),
            routeId: String(i + 1).padStart(12, "0"),
            ...(matrix && i > 0 && { uncounted: true as const }),
          }));
          const runners = [];
          if (matrix) {
            for (const pick of picks) runners.push((await router.route(pick)).runner);
          } else {
            const decisions = await Promise.all(picks.map((pick) => router.route(pick)));
            runners.push(...decisions.map((d) => d.runner).sort());
          }
          // Equal-size jobs make the exact split independent of who wins a race.
          const used = age < 120_000 ? 4 : 8;
          const step = maxRunning.jobs ?? Math.floor(maxRunning.vcpus / 8);
          const fit = Math.min(jobs - 1, Math.floor((vcpus - used) / 8), step - 1);
          expect(runners).toEqual([
            ...Array(fit).fill("beam-8vcpu-ubuntu-2404"),
            ...Array(4 - fit).fill("ubuntu-latest"),
          ]);
          expect(await router.usage()).toMatchObject({ dayCount: matrix ? 2 : 5, monthRouted: 5 });
        } finally {
          warn.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    test("a backlog can't queue a job larger than the entire Beam plan", async () => {
      const steps = [{ key: "beam", maxWait: { minutes: 5 }, maxRunning: { jobs: 1 } }];
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps }))
        .run();
      readAccount.mockResolvedValue({ ...account, vcpus: { used: 4, limit: 4 } });
      for (let i = 1; i <= 3; i++)
        await env.DB.prepare(
          "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, kind, name, labels, head_sha, status, github_created_at, created_at, updated_at) values (?1, 7, 1, 'leonel/cabal', 900, 1, 'job', 'test', ?2, 'abc', 'queued', ?3, ?3, ?3)",
        )
          .bind(i, JSON.stringify(["beam-4vcpu-ubuntu-2404"]), Date.now() - 600_000)
          .run();
      expect(await router.route(hosted(1, []))).toMatchObject({
        runner: null,
        skipped: [{ reason: "running_limit", running: { needs: 8, limit: 4, plan: true } }],
      });
    });

    test("keeps the limit it last had while Beam asks us to wait, and counts the jobs itself", async () => {
      const [{ createdAt }] = await createDb(env.DB).select().from(schema.providerConnection);
      state.data.set("provider-limits:beam", {
        keySavedAt: createdAt.getTime(),
        rooms: [{ unit: "jobs", limit: 2, at: Date.now() }],
      });
      readAccount.mockRejectedValue(new ProviderBusyError("429 from Beam", 90));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(sent.filter((job) => job.runner !== null && job.step === "beam")).toHaveLength(2);
      const lines = vi.mocked(console.info).mock.calls.map(([line]) => JSON.parse(line));
      expect(lines).toContainEqual(
        expect.objectContaining({ event: "routing.decision", oldLimits: ["beam"] }),
      );
    });

    test("still fills the account's room when the step has a running limit of its own", async () => {
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({
            steps: [{ key: "beam", maxRunning: { jobs: 3 } }, { key: "github" }],
          }),
        )
        .run();
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(sent.filter((job) => job.runner !== null && job.step === "beam")).toHaveLength(2);
    });

    test("relays that ask at once share the room Beam has left, from one reading", async () => {
      const sent = await Promise.all([1, 2, 3, 4].map((id) => router.route(hosted(id))));
      const passedOn = sent.filter(({ runner }) => runner === "ubuntu-latest");
      expect(passedOn).toHaveLength(2);
      expect(passedOn[0]).toMatchObject({
        skipped: [
          {
            key: "beam",
            reason: "running_limit",
            running: { used: 24, needs: 8, limit: 30, unit: "vcpus", plan: true },
          },
        ],
      });
      expect(readAccount).toHaveBeenCalledTimes(1);
      // With nowhere else to go, the job waits in Beam's queue.
      expect(await router.route(hosted(5, []))).toMatchObject({ step: "beam" });
    });

    test("remembers the jobs it sent when the object is evicted", async () => {
      await Promise.all([1, 2].map((id) => router.route(hosted(id))));
      const woken = new Router(state.ctx as never, env);
      expect(await woken.route(hosted(3))).toMatchObject({ runner: "ubuntu-latest" });
    });

    test("passes jobs on while Beam is paused or out of credit", async () => {
      readAccount.mockResolvedValue({ ...account, outOfCredit: true });
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "beam", reason: "provider_held", held: { reason: "no_credit" } }],
      });
    });

    test("takes every job when Beam can't be read", async () => {
      readAccount.mockRejectedValue(new Error("503"));
      const sent = await Promise.all([1, 2, 3, 4].map((id) => router.route(hosted(id))));
      expect(new Set(sent.map(({ runner }) => runner))).toEqual(
        new Set(["beam-8vcpu-ubuntu-2404"]),
      );
    });
  });

  describe("a Quiet Robot step", () => {
    const hosted = (runId: number, github = ["ubuntu-latest"]) => ({
      ...job(runId),
      ...relayInputs({ quietrobot: ["quietrobot-4cpu"], github }),
    });
    const free = { plan: "free", limit: 1, creditReady: true, pools: null, jobs: [] };
    const full = {
      key: "quietrobot",
      reason: "running_limit",
      running: { used: 1, needs: 1, limit: 1, unit: "jobs", plan: true },
    };
    let readAccount: MockInstance<typeof quietrobot.readAccount>;
    beforeEach(async () => {
      await connect("quietrobot");
      readAccount = vi.spyOn(quietrobot, "readAccount").mockResolvedValue(free);
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "quietrobot" }, { key: "github" }] }))
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    test("sends the Free plan's one job there and the rest on", async () => {
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      const passedOn = sent.filter(({ runner }) => runner === "ubuntu-latest");
      expect(passedOn).toHaveLength(2);
      expect(passedOn[0]).toMatchObject({ skipped: [full] });
      expect(readAccount).toHaveBeenCalledTimes(1);
      // With nowhere else to go, the job waits in Quiet Robot's queue.
      expect(await router.route(hosted(4, []))).toMatchObject({ step: "quietrobot" });
    });

    test("keeps to the one job by its own count while the jobs can't be read", async () => {
      readAccount.mockResolvedValue({ ...free, jobs: null });
      expect(await router.route(hosted(1))).toMatchObject({ step: "quietrobot" });
      expect(await router.route(hosted(2))).toMatchObject({ step: "github", skipped: [full] });
      const woken = new Router(state.ctx as never, env);
      expect(await woken.route(hosted(3))).toMatchObject({ step: "github" });
    });

    test("sends one job at a time without a key, whatever limit the step sets", async () => {
      await env.DB.prepare("delete from provider_connection").run();
      const steps = [{ key: "quietrobot", maxRunning: { jobs: 3 } }, { key: "github" }];
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps }))
        .run();
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(sent.filter(({ runner }) => runner === "ubuntu-latest")).toHaveLength(2);
      expect(readAccount).not.toHaveBeenCalled();
    });

    test("passes jobs on without credit, and behind one that has waited on the plan", async () => {
      readAccount.mockResolvedValue({ ...free, creditReady: false });
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ reason: "provider_held", held: { reason: "no_credit" } }],
      });
      readAccount.mockResolvedValue({
        ...free,
        limit: null,
        jobs: [
          {
            runId: 9,
            repo: "leonel/other",
            label: "quietrobot",
            createdAt: new Date(Date.now() - 120_000),
            done: false,
            waitingFor: "plan_limit",
          },
        ],
      });
      const other = new Router(memoryState().ctx as never, env);
      expect(await other.route(hosted(2))).toMatchObject({
        step: "github",
        skipped: [{ reason: "backed_up", backlog: { jobs: 1, minutes: 1 } }],
      });
    });

    test("takes every job while an account without a limit can't be read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await env.DB.prepare("update provider_connection set plan = 'pro'").run();
      readAccount.mockRejectedValue(new Error("503"));
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(new Set(sent.map(({ runner }) => runner))).toEqual(new Set(["quietrobot-4cpu"]));
    });
  });

  describe("a bead step", () => {
    const hosted = (runId: number, github = ["ubuntu-latest"]) => ({
      ...job(runId),
      ...relayInputs({ bead: ["bead"], github }),
    });
    const account = {
      suspended: false,
      labels: [{ label: "bead", size: "medium", usdPerMinute: 0.002 }],
      balance: { freeUsd: 1.6, reservedUsd: 0 },
      fullSizes: [],
      jobs: [],
    };
    let readAccount: MockInstance<typeof bead.readAccount>;
    beforeEach(async () => {
      await connect("bead");
      readAccount = vi.spyOn(bead, "readAccount").mockResolvedValue(account);
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "bead" }, { key: "github" }] }))
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    test("still fills the account's room when the step has a running limit of its own", async () => {
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({
            steps: [{ key: "bead", maxRunning: { jobs: 3 } }, { key: "github" }],
          }),
        )
        .run();
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(sent.filter((job) => job.runner !== null && job.step === "bead")).toHaveLength(2);
    });

    test("relays that ask at once share the credit, from one reading", async () => {
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      const passedOn = sent.filter(({ runner }) => runner === "ubuntu-latest");
      expect(passedOn).toHaveLength(1);
      expect(passedOn[0]).toMatchObject({
        skipped: [{ key: "bead", reason: "provider_full", room: { cause: "credit" } }],
      });
      expect(readAccount).toHaveBeenCalledTimes(1);
      // The credit covers the job once another ends, so with nowhere else to go it waits at bead.
      expect(await router.route(hosted(4, []))).toMatchObject({ step: "bead" });
      const woken = new Router(state.ctx as never, env);
      expect(await woken.route(hosted(5))).toMatchObject({ runner: "ubuntu-latest" });
    });

    test("a busy size can't queue a job that even the full balance won't cover", async () => {
      readAccount.mockResolvedValue({
        ...account,
        fullSizes: ["medium"],
        balance: { freeUsd: 0.3, reservedUsd: 0 },
      });
      expect(await router.route(hosted(1, []))).toMatchObject({
        runner: null,
        skipped: [
          { reason: "provider_full", room: { cause: "credit" } },
          { key: "github", reason: "not_configured" },
        ],
      });
    });

    test("fails a job all the credit wouldn't cover when nothing else takes it", async () => {
      readAccount.mockResolvedValue({
        ...account,
        balance: { freeUsd: 0.3, reservedUsd: 0 },
      });
      expect(await router.route(hosted(1, []))).toMatchObject({
        runner: null,
        reason: expect.stringContaining(
          "bead sets aside $0.75 of credit to start this job and your account had $0.30 free",
        ),
      });
    });

    test("passes jobs on while bead has no machine free, leaves jobs waiting or is suspended", async () => {
      const waiting = {
        runId: 9,
        label: "bead",
        createdAt: new Date(Date.now() - 120_000),
        waiting: true,
        reason: "capacity",
      };
      const cases: [Partial<BeadAccount>, object][] = [
        [{ fullSizes: ["medium"] }, { reason: "provider_full", room: { cause: "size" } }],
        [{ jobs: [waiting] }, { reason: "backed_up", backlog: { jobs: 1, minutes: 1 } }],
        [{ suspended: true }, { reason: "provider_held", held: { reason: "app_suspended" } }],
      ];
      for (const [change, skip] of cases) {
        readAccount.mockResolvedValue({ ...account, ...change });
        const fresh = new Router(state.ctx as never, env);
        expect(await fresh.route(hosted(1))).toMatchObject({
          step: "github",
          skipped: [{ key: "bead", ...skip }],
        });
      }
    });

    test("takes every job when bead can't be read", async () => {
      readAccount.mockRejectedValue(new Error("503"));
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(new Set(sent.map(({ runner }) => runner))).toEqual(new Set(["bead"]));
    });
  });

  test("skips GitHub once the account's minutes and budget are used up, with no cap set", async () => {
    const now = Date.now();
    const cycle = monthOf(now).getTime();
    await env.DB.batch([
      env.DB.prepare(
        "insert into actions_billing (installation_id, plan, budget_amount, budget_prevent_further_usage, checked_at, read_at, created_at, updated_at) values (7, 'free', 0, true, ?1, ?1, ?1, ?1)",
      ).bind(now),
      // 2,000 minutes at $0.006, all of them included.
      env.DB.prepare(
        "insert into actions_usage (installation_id, cycle_start, repository_name, sku, unit_type, quantity, gross_amount, net_amount, created_at, updated_at) values (7, ?1, 'app', 'Actions Linux', 'Minutes', 2000, 12, 0, ?2, ?2)",
      ).bind(cycle, now),
      env.DB.prepare("update workspace set runner_order = ?1").bind(
        JSON.stringify({ steps: [{ key: "github" }, { key: "depot" }] }),
      ),
    ]);
    const asks = (runId: number, depot: string[]) => ({
      ...job(runId),
      ...relayInputs({ github: ["ubuntu-latest"], depot }),
    });
    expect(await router.route(asks(1, ["depot-ubuntu-24.04"]))).toMatchObject({
      step: "depot",
      skipped: [{ key: "github", reason: "github_budget_spent" }],
    });
    // Nothing else is set up for this one.
    expect(await router.route(asks(2, []))).toMatchObject({
      step: "github",
      skipped: [{ reason: "github_budget_spent", lastResort: true }, { key: "depot" }],
    });
  });

  describe("a Jog step", () => {
    const hosted = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ jog: ["jog-2vcpu"], github: ["ubuntu-latest"] }),
    });
    const account = (availableUsd: number, used = 4200) => ({
      organization: "leonel",
      balance: {
        availableUsd,
        creditLineUsd: 0,
        freeMinutes: { month: 5000, used, left: 5000 - used, pocketLeft: 0 },
      },
    });
    let readAccount: MockInstance<typeof jog.readAccount>;
    beforeEach(async () => {
      await connect("jog");
      readAccount = vi.spyOn(jog, "readAccount").mockResolvedValue(account(5));
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({ steps: [{ key: "jog", limit: { percent: 50 } }, { key: "github" }] }),
        )
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    test("its minutes limit goes by Jog's own count, which the dashboard shows too", async () => {
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "jog", reason: "minutes_limit", minutes: { usedMinutes: 4200 } }],
      });
      expect(await router.providerAccount("w1", "jog")).toMatchObject({
        ok: true,
        account: account(5),
      });
      expect(readAccount).toHaveBeenCalledTimes(1);
    });

    test("is skipped out of credit", async () => {
      readAccount.mockResolvedValue(account(0, 0));
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "jog", reason: "provider_held", held: { reason: "out_of_credit" } }],
      });
    });

    test("while Jog asks us to wait, it's asked once and our own count stands in", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      readAccount.mockRejectedValue(new ProviderBusyError("429 from usejog.com", 30));
      for (const id of [1, 2, 3])
        expect(await router.route(hosted(id))).toMatchObject({ step: "jog" });
      expect(await router.providerAccount("w1", "jog")).toEqual({
        ok: false,
        reason: "read_failed",
      });
      expect(readAccount).toHaveBeenCalledTimes(1);
    });
  });

  describe("a Groundbox step", () => {
    const hosted = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ groundbox: ["groundbox-2vcpu"], github: ["ubuntu-latest"] }),
    });
    const account: GroundboxAccount = {
      team: "leonel",
      plan: "free",
      status: "active",
      freeMinutes: { included: 3000, used: 2000, left: 1000, periodStart: null, resetsAt: null },
      planEndsAt: null,
      balanceUsd: 5,
      ciSpentUsd: 0,
      caps: null,
    };
    let readAccount: MockInstance<typeof groundbox.readAccount>;
    beforeEach(async () => {
      readAccount = vi.spyOn(groundbox, "readAccount").mockResolvedValue(account);
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({
            steps: [{ key: "groundbox", limit: { percent: 50 } }, { key: "github" }],
          }),
        )
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    test("is skipped past its minutes limit, or while Groundbox holds the account", async () => {
      await connect("groundbox");
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "groundbox", reason: "minutes_limit", minutes: { usedMinutes: 2000 } }],
      });
      readAccount.mockResolvedValue({ ...account, status: "held", freeMinutes: null });
      const fresh = new Router(state.ctx as never, env);
      expect(await fresh.route(hosted(2))).toMatchObject({
        step: "github",
        skipped: [{ key: "groundbox", reason: "provider_held", held: { reason: "account_held" } }],
      });
    });

    test("takes every job without a connection, and the limit holds as soon as there is one", async () => {
      expect(await router.route(hosted(1))).toMatchObject({ step: "groundbox" });
      expect(await router.providerAccount("w1", "groundbox")).toMatchObject({
        reason: "not_connected",
      });
      await connect("groundbox");
      expect(await router.providerAccount("w1", "groundbox")).toMatchObject({ ok: true });
      expect(await router.route(hosted(2))).toMatchObject({ step: "github" });
      expect(readAccount).toHaveBeenCalledTimes(1);
    });
  });

  describe("an Avrea step", () => {
    const hosted = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ avrea: ["avrea-ubuntu-latest"], github: ["ubuntu-latest"] }),
    });

    test("is skipped past its minutes limit, and takes every job when Avrea can't be read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await connect("avrea");
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({ steps: [{ key: "avrea", limit: { percent: 50 } }, { key: "github" }] }),
        )
        .run();
      const freeMinutes = { total: 3000, used: 2000, periodStart: null };
      const readAccount = vi.spyOn(avrea, "readAccount").mockResolvedValue({ freeMinutes });
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "avrea", reason: "minutes_limit", minutes: { usedMinutes: 2000 } }],
      });
      readAccount.mockRejectedValue(new Error("503"));
      const fresh = new Router(state.ctx as never, env);
      expect(await fresh.route(hosted(2))).toMatchObject({ step: "avrea" });
      readAccount.mockRestore();
    });
  });

  test("a Boat step takes a public repo's job once the account allows it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await env.DB.prepare("update workspace set runner_order = ?1")
      .bind(JSON.stringify({ steps: [{ key: "boat" }, { key: "github" }] }))
      .run();
    const hosted = (runId: number) => ({
      ...job(runId),
      private: false,
      ...relayInputs({ boat: ["boat"], github: ["ubuntu-latest"] }),
    });
    const skipped = { step: "github", skipped: [{ key: "boat", reason: "public_repo" }] };
    expect(await router.route(hosted(1))).toMatchObject(skipped);
    await connect("boat");
    const readAccount = vi.spyOn(boat, "readAccount").mockResolvedValue({
      publicRepos: { allowPublicRepos: true, publicRepoUsers: [] },
      blockedSizes: [],
    });
    const connected = new Router(state.ctx as never, env);
    expect(await connected.route(hosted(2))).toMatchObject({ step: "boat" });
    readAccount.mockRejectedValue(new Error("503"));
    const fresh = new Router(state.ctx as never, env);
    expect(await fresh.route(hosted(3))).toMatchObject(skipped);
    readAccount.mockRestore();
  });

  test("a Boat step passes on a job of a size the account's plan doesn't include", async () => {
    await env.DB.prepare("update workspace set runner_order = ?1")
      .bind(JSON.stringify({ steps: [{ key: "boat" }, { key: "github" }] }))
      .run();
    await connect("boat");
    const readAccount = vi
      .spyOn(boat, "readAccount")
      .mockResolvedValue({ publicRepos: null, blockedSizes: ["large", "xlarge"] });
    const on = (runId: number, label: string) => ({
      ...job(runId),
      ...relayInputs({ boat: [label], github: ["ubuntu-latest"] }),
    });
    expect(await router.route(on(1, "boat-large"))).toMatchObject({
      step: "github",
      skipped: [{ key: "boat", reason: "provider_held", held: { reason: "size_needs_plan" } }],
    });
    expect(await router.route(on(2, "boat"))).toMatchObject({ step: "boat", runner: "boat" });
    readAccount.mockRestore();
  });

  describe("a Runloft step", () => {
    const label = "runloft-ubuntu-24.04-4cpu";
    const hosted = (runId: number, github = ["ubuntu-latest"]) => ({
      ...job(runId),
      ...relayInputs({ runloft: [label], github }),
    });
    const account = (changes = {}) => ({
      balance: {
        creditUsd: 5,
        freeMinutes: 0,
        heldUsd: 0,
        waiting: [],
        blocked: null,
        ...changes,
      },
      jobs: [],
    });
    let readAccount: MockInstance<typeof runloft.readAccount>;
    beforeEach(async () => {
      await connect("runloft");
      readAccount = vi.spyOn(runloft, "readAccount").mockResolvedValue(account());
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "runloft" }, { key: "github" }] }))
        .run();
    });
    afterEach(() => readAccount.mockRestore());

    test("still fills the account's room when the step has a running limit of its own", async () => {
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(
          JSON.stringify({
            steps: [{ key: "runloft", maxRunning: { jobs: 3 } }, { key: "github" }],
          }),
        )
        .run();
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      expect(sent.filter((job) => job.runner !== null && job.step === "runloft")).toHaveLength(2);
    });

    test("relays that ask at once share the balance, from one reading", async () => {
      const sent = await Promise.all([1, 2, 3].map((id) => router.route(hosted(id))));
      const passedOn = sent.filter(({ runner }) => runner === "ubuntu-latest");
      expect(passedOn).toHaveLength(1);
      expect(passedOn[0]).toMatchObject({
        skipped: [{ key: "runloft", reason: "provider_full", room: { cause: "credit" } }],
      });
      expect(readAccount).toHaveBeenCalledTimes(1);
      const woken = new Router(state.ctx as never, env);
      expect(await woken.route(hosted(4))).toMatchObject({ runner: "ubuntu-latest" });
    });

    test("a job nothing else takes waits there while any balance is left", async () => {
      readAccount.mockResolvedValue(account({ creditUsd: 0.5 }));
      expect(await router.route(hosted(1))).toMatchObject({ step: "github" });
      expect(await router.route(hosted(2, []))).toMatchObject({ step: "runloft" });
    });

    test("is skipped out of credit, and takes every job when Runloft can't be read", async () => {
      readAccount.mockResolvedValue(account({ creditUsd: 0 }));
      expect(await router.route(hosted(1))).toMatchObject({
        step: "github",
        skipped: [{ key: "runloft", reason: "provider_held", held: { reason: "out_of_credit" } }],
      });
      readAccount.mockRejectedValue(new Error("503"));
      const fresh = new Router(state.ctx as never, env);
      const sent = await Promise.all([2, 3, 4].map((id) => fresh.route(hosted(id))));
      expect(new Set(sent.map(({ runner }) => runner))).toEqual(new Set([label]));
    });
  });

  describe("a hosted step with a limit on running jobs", () => {
    const hosted = (runId: number, depot = "depot-ubuntu-24.04-4") => ({
      ...job(runId),
      ...relayInputs({ depot: [depot], github: ["ubuntu-latest"] }),
    });
    const setOrder = (maxRunning: object) =>
      env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [{ key: "depot", maxRunning }, { key: "github" }] }))
        .run();
    beforeEach(() => setOrder({ vcpus: 16 }));

    test("sends jobs to the next step once the account's jobs fill it", async () => {
      for (let id = 1; id <= 3; id++) await seen(id, 900, undefined, 60_000);
      expect(await router.route(hosted(1))).toMatchObject({ step: "depot", skipped: [] });
      expect(await router.route(hosted(2))).toMatchObject({
        runner: "ubuntu-latest",
        skipped: [
          {
            key: "depot",
            reason: "running_limit",
            running: { used: 16, needs: 4, limit: 16, unit: "vcpus" },
          },
        ],
      });
    });

    test("relays that ask at once don't all get the same room", async () => {
      const sent = await Promise.all([1, 2, 3, 4, 5, 6].map((id) => router.route(hosted(id))));
      expect(sent.filter(({ runner }) => runner === "ubuntu-latest")).toHaveLength(2);
    });

    test("splits a matrix routed leg by leg between the steps", async () => {
      await setOrder({ vcpus: 32 });
      const legs: (string | null)[] = [];
      for (let leg = 0; leg < 11; leg++) legs.push((await router.route(hosted(1))).runner);
      expect(legs.filter((runner) => runner === "depot-ubuntu-24.04-4")).toHaveLength(8);
      expect(legs.slice(8)).toEqual(Array(3).fill("ubuntu-latest"));
    });

    test("a job counts once when GitHub queues it, and not after it finishes", async () => {
      await setOrder({ jobs: 1 });
      const start = Date.now();
      vi.useFakeTimers({ now: start, toFake: ["Date"] });
      try {
        expect(await router.route(hosted(1))).toMatchObject({ step: "depot" });
        vi.setSystemTime(start + 10_000);
        await seen(1, 1);
        await setOrder({ jobs: 2 });
        expect(await router.route(hosted(2))).toMatchObject({ step: "depot" });
        vi.setSystemTime(start + 20_000);
        await seen(2, 2);
        expect(await router.route(hosted(3))).toMatchObject({ step: "github" });
        await env.DB.prepare("update job_timing set completed_at = ?1").bind(Date.now()).run();
        vi.setSystemTime(start + 30_000);
        expect(await router.route(hosted(4))).toMatchObject({ step: "depot" });
      } finally {
        vi.useRealTimers();
      }
    });

    test("still answers when the hold can't be stored", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const put = state.ctx.storage.put;
      vi.spyOn(state.ctx.storage, "put").mockImplementation(async (key, value) => {
        if (key === "running-holds") throw new Error("storage failed");
        return put(key, value);
      });
      expect(await router.route(hosted(1))).toMatchObject({ step: "depot" });
    });

    test("remembers the jobs it sent when the object is evicted", async () => {
      await setOrder({ jobs: 1 });
      expect(await router.route(hosted(1))).toMatchObject({ step: "depot" });
      const woken = new Router(state.ctx as never, env);
      expect(await woken.route(hosted(2))).toMatchObject({ step: "github" });
    });

    test("a pick cut off before its answer was stored can reclaim the last slot", async () => {
      await setOrder({ jobs: 1 });
      const pick = { ...hosted(1), routeId: "000000000001" };
      expect(await router.route(pick)).toMatchObject({ step: "depot" });
      // The hold was saved, but the caller lost the answer and the Router restarted.
      state.data.set(`asked:${pick.routeId}`, { at: Date.now() });
      const restarted = new Router(state.ctx as never, env);
      expect(await restarted.route(pick)).toMatchObject({ step: "depot" });
      expect(await restarted.route(hosted(2))).toMatchObject({
        step: "github",
        skipped: [{ running: { used: 1 } }],
      });
    });

    test("a job another step takes gives its room back", async () => {
      const limited = { key: "depot", maxRunning: { jobs: 1 } };
      const spent = { ...limited, spendLimit: { usd: 1 } };
      const save = (steps: object[]) =>
        env.DB.prepare("update workspace set runner_order = ?1")
          .bind(JSON.stringify({ steps: [...steps, { key: "github" }] }))
          .run();
      await save([spent]);
      const spend = { get: async () => ({ account: "leonel", spentUsd: 5 }) };
      Object.assign(router, { spend });
      expect(await router.route(hosted(1))).toMatchObject({
        skipped: [{ key: "depot", reason: "spend_limit" }],
      });
      await save([limited]);
      expect(await router.route(hosted(2))).toMatchObject({ step: "depot", skipped: [] });
    });

    test("a dollar cap leaves out the provider's free minutes when it says so", async () => {
      const setCap = (spendLimit: object) =>
        env.DB.prepare("update workspace set runner_order = ?1")
          .bind(JSON.stringify({ steps: [{ key: "checklane", spendLimit }, { key: "github" }] }))
          .run();
      await setCap({ usd: 5, pastFree: true });
      const checklane = (runId: number) => ({
        ...job(runId),
        ...relayInputs({ checklane: ["checklane-2vcpu"], github: ["ubuntu-latest"] }),
      });
      const { installationId } = checklane(1);
      const spend = (usd: number) =>
        env.DB.prepare(
          "insert into provider_spend_month (installation_id, month, provider, usd_micros, jobs) values (?1, ?2, 'checklane', ?3, 1) on conflict (installation_id, month, provider) do update set usd_micros = excluded.usd_micros",
        )
          .bind(installationId, monthOf(Date.now()).getTime(), usd * 1_000_000)
          .run();
      // 3,000 free minutes at $0.002 are $6, so $10 of jobs is $4 past them.
      await spend(10);
      expect(await router.route(checklane(1))).toMatchObject({ step: "checklane" });
      await spend(12);
      expect(await new Router(state.ctx as never, env).route(checklane(2))).toMatchObject({
        step: "github",
        skipped: [{ key: "checklane", reason: "spend_limit", spend: { spentUsd: 6, limitUsd: 5 } }],
      });
      // A cap saved without it counts them, as it always did.
      await setCap({ usd: 5 });
      await spend(5);
      expect(await new Router(state.ctx as never, env).route(checklane(3))).toMatchObject({
        step: "github",
        skipped: [{ key: "checklane", reason: "spend_limit", spend: { spentUsd: 5, limitUsd: 5 } }],
      });
    });

    test("takes the job anyway when no other step can, and counts it", async () => {
      await setOrder({ jobs: 1 });
      const only = (runId: number) => ({
        ...job(runId),
        ...relayInputs({ depot: ["depot-ubuntu-24.04"] }),
      });
      expect(await router.route(only(1))).toMatchObject({ step: "depot" });
      expect(await router.route(only(2))).toMatchObject({ step: "depot", skipped: [] });
      expect(await router.route(hosted(3))).toMatchObject({
        skipped: [{ reason: "running_limit", running: { used: 2 } }],
      });
    });

    test("takes jobs when the running ones can't be read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await env.DB.prepare("alter table job_timing rename to job_timing_gone").run();
      expect(await router.route(hosted(1))).toMatchObject({ step: "depot", skipped: [] });
    });
  });

  test("relays that arrive together each count", async () => {
    const hosted = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ github: ["ubuntu-latest"] }),
    });
    await Promise.all([router.route(hosted(1)), router.route(hosted(2))]);
    expect(await router.usage()).toMatchObject({ dayCount: 2, monthCount: 2, monthRouted: 2 });
  });

  test("a job its machine started is already sent when its queued webhook comes again", async () => {
    running = 0;
    const routeId = (await router.route(job(1))).runner!.slice(3);
    expect(await router.claim(routeId, queued(1, 41))).toMatchObject({ id: routeId });
    await router.release(routeId);
    expect(await router.claim(routeId, queued(1, 41))).toBe("already_sent");
    // A re-run is another job, which reroute handles.
    expect(await router.claim(routeId, queued(1, 42))).toBeNull();
  });

  test("a waiting job one drain sent to its machine doesn't wait again in another", async () => {
    const waiting = (await router.route(job(1))).runner!.slice(3);
    expect(await router.claim(waiting, queued(1, 41))).toBe("waiting");
    running = 0;
    // The second drain reads the line, then waits on the machine's status until the first is done.
    const link = env.MACHINE_LINK.getByName("m1");
    let statuses = 0;
    let firstDone!: () => void;
    const done = new Promise<void>((resolve) => (firstDone = resolve));
    const slow = new Router(
      state.ctx as never,
      {
        ...env,
        MACHINE_LINK: {
          getByName: () => ({
            ...link,
            status: async () => {
              if (++statuses === 2) await done;
              return link.status();
            },
          }),
        },
      } as unknown as Env,
    );
    const first = slow.alarm();
    const second = slow.alarm();
    await first;
    firstDone();
    await second;
    expect(run).toHaveBeenCalledOnce();
    expect([...state.data.keys()].filter((key) => key.startsWith("wait:"))).toEqual([]);
  });

  test.each(["offline", "wrong_place"])(
    "a job whose machine answers %s as it's sent waits for a machine afresh",
    async (result) => {
      const waiting = (await router.route(job(1))).runner!.slice(3);
      await router.claim(waiting, queued(1, 41));
      // It waited a long time with no machine online before this one came back.
      const key = `wait:${waiting}`;
      state.data.set(key, { ...(state.data.get(key) as object), noMachineSince: 0 });
      running = 0;
      run.mockResolvedValueOnce(result);
      await router.alarm();
      expect(state.data.get(key)).toMatchObject({ jobId: 41, noMachineSince: undefined });
      // And goes out again.
      await router.alarm();
      expect(run).toHaveBeenCalledTimes(2);
      expect(state.data.has(key)).toBe(false);
    },
  );

  test("a job whose send failed stays with a machine that may have it, or can't say", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [runId, answer] of [
      [1, async () => true],
      [2, async () => Promise.reject(new Error("overloaded"))],
    ] as const) {
      running = 1;
      const waiting = (await router.route(job(runId))).runner!.slice(3);
      await router.claim(waiting, queued(runId, 40 + runId));
      running = 0;
      run.mockClear().mockRejectedValueOnce(new Error("Durable Object reset"));
      connecting.mockImplementationOnce(answer);
      await router.alarm();
      await router.alarm();
      expect(run).toHaveBeenCalledOnce();
      expect(state.data.has(`wait:${waiting}`)).toBe(false);
      // The sweep takes over if the machine turns out not to have it.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * 60_000 });
      expect(await router.holds(waiting, queued(runId, 40 + runId))).toBe(false);
      vi.useRealTimers();
      state.data.delete(`route:${waiting}`);
    }
  });

  // A MachineLink error arrives over RPC as a plain Error that keeps its own fields, not its class.
  test.each([
    ["GitHub's 503 as a warning", 503, "warn"],
    ["GitHub's refusal as an error", 422, "error"],
  ] as const)(
    "a job whose send failed goes back in line and out again, logging %s",
    async (_, status, level) => {
      const lines = { warn: [] as string[], error: [] as string[] };
      vi.spyOn(console, "warn").mockImplementation((line) => void lines.warn.push(line));
      vi.spyOn(console, "error").mockImplementation((line) => void lines.error.push(line));
      const waiting = (await router.route(job(1))).runner!.slice(3);
      await router.claim(waiting, queued(1, 41));
      running = 0;
      run.mockRejectedValueOnce(Object.assign(new Error(`failed with ${status}`), { status }));
      await router.alarm();
      expect(state.data.get(`wait:${waiting}`)).toMatchObject({ jobId: 41 });
      const dispatches = (at: "warn" | "error") =>
        lines[at].map((line) => JSON.parse(line)).filter((l) => l.event === "machine.dispatch");
      expect(dispatches(level)).toEqual([expect.objectContaining({ result: "error", jobId: 41 })]);
      expect(dispatches(level === "warn" ? "error" : "warn")).toEqual([]);
      await router.alarm();
      expect(run).toHaveBeenCalledTimes(2);
      expect(state.data.has(`wait:${waiting}`)).toBe(false);
    },
  );

  test("a machine is noted as gone when it's seen gone, not when a slow drain began", async () => {
    const waiting = (await router.route(job(1))).runner!.slice(3);
    await router.claim(waiting, queued(1, 41));
    vi.useFakeTimers();
    try {
      const endsAt = Date.now() + 3 * 60_000;
      const slow = new Router(
        state.ctx as never,
        {
          ...env,
          DB: overloadedD1(env.DB, () => endsAt),
          MACHINE_LINK: {
            getByName: () => ({ status: async () => ({ online: false }), setWaiting }),
          },
        } as unknown as Env,
      );
      const alarm = outlastOverload(() => slow.alarm());
      await vi.runAllTimersAsync();
      await alarm;
      const { noMachineSince } = state.data.get(`wait:${waiting}`) as { noMachineSince: number };
      expect(noMachineSince).toBeGreaterThanOrEqual(endsAt);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the busy machine hears how many jobs wait for it, and when none do", async () => {
    const first = (await router.route(job(1))).runner!.slice(3);
    await router.route(job(2));
    await router.alarm();
    // The second pick drains the line first, with one job in it.
    expect(counts()).toEqual([
      ["w1", 1],
      ["w1", 2],
    ]);
    expect(setWaiting.mock.calls[1]![1].map((queued) => queued.repo)).toEqual([
      "leonel/cabal",
      "leonel/cabal",
    ]);
    // Unchanged: nothing more to say.
    await router.alarm();
    expect(setWaiting).toHaveBeenCalledTimes(2);
    await router.claim(first, queued(1, 41));
    running = 0;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(counts().at(-1)).toEqual(["w1", 1]);
    // The last one ends while it waits.
    const [second] = [...state.data.keys()].filter((key) => key.startsWith("wait:"));
    running = 1;
    await router.dropWaiting(second!.slice(5), queued(2, 42));
    await router.alarm();
    expect(counts().at(-1)).toEqual(["w1", 0]);
  });

  test("a waiting job is named in the queue once its queued webhook says which job it is", async () => {
    await env.DB.prepare(
      `insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, workflow_name, name, labels, created_at, updated_at)
        values (42, 7, 1, 'leonel/cabal', 2, 1, 'CI', 'test', '[]', ?1, ?1)`,
    )
      .bind(Date.now())
      .run();
    await router.route(job(1));
    const waiting = (await router.route(job(2))).runner!.slice(3);
    await router.alarm();
    expect(setWaiting.mock.calls.at(-1)![1]).toEqual([
      { repo: "leonel/cabal", since: expect.any(Number) },
      { repo: "leonel/cabal", since: expect.any(Number) },
    ]);
    expect(await router.claim(waiting, queued(2, 42))).toBe("waiting");
    expect(setWaiting.mock.calls.at(-1)![1]).toEqual([
      { repo: "leonel/cabal", since: expect.any(Number) },
      { repo: "leonel/cabal", since: expect.any(Number), name: "test", workflow: "CI" },
    ]);
  });

  test("a full machine hears when a job that fit it went to GitHub instead", async () => {
    const decision = await router.route({
      ...job(1),
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    });
    expect(decision).toMatchObject({ step: "github", runner: "ubuntu-latest" });
    expect(spilled).toHaveBeenCalledOnce();
    running = 0;
    await router.route({
      ...job(2),
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    });
    expect(spilled).toHaveBeenCalledOnce();
  });

  test("each routing decision logs one routing.decision line with what charts group by", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const decisions = () =>
      info.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((line) => line.event === "routing.decision");
    await router.route({
      ...job(1),
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    });
    const waited = await router.route(job(2));
    expect(decisions()).toMatchObject([
      {
        level: "info",
        service: "api",
        result: "routed",
        step: "github",
        runnerKind: "github",
        runner: "ubuntu-latest",
        skipped: ["machine:machine_full"],
        workspaceId: "w1",
        installationId: 7,
        repo: "leonel/cabal",
        runId: 1,
      },
      {
        result: "waiting",
        step: "machine",
        runnerKind: "machine",
        reason: "machine_full",
        routeId: waited.runner!.slice(3),
        runId: 2,
      },
    ]);
    expect(decisions()[1]).not.toHaveProperty("runner");
    expect(decisions()[0].decideMs).toBeTypeOf("number");
  });

  test("a full machine with no fallback answers a route label instead of failing", async () => {
    const decision = await router.route(job(1));
    expect(decision).toMatchObject({ step: "machine", skipped: [], notInOrder: [] });
    expect(decision.runner).toMatch(/^rr-[0-9a-f]{12}$/);
    expect([...state.data.keys()].filter((key) => /^(route|wait):/.test(key))).toEqual([
      `wait:${decision.runner!.slice(3)}`,
    ]);
    expect(state.alarm()).not.toBeNull();
  });

  test("says which machines the line waits for, and why nothing else took each job", async () => {
    expect(await router.line()).toEqual({ machineIds: [], jobs: [] });
    // Two labels for GitHub, which can only take one. The steps with no label at all aren't listed.
    await router.route({
      ...job(1),
      ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest", "ubuntu-24.04"] }),
    });
    await router.alarm();
    expect(await router.line()).toEqual({
      machineIds: ["m1"],
      jobs: [
        {
          repo: "leonel/cabal",
          passed: [expect.objectContaining({ key: "github", reason: "too_many_labels" })],
        },
      ],
    });
  });

  test("the queued job goes to the machine once a slot frees, under the label it waited on", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    expect(await router.claim(routeId, queued(1, 42))).toBe("waiting");
    expect(run).not.toHaveBeenCalled();
    running = 0;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]).toEqual([
      {
        route: expect.objectContaining({
          id: routeId,
          machineId: "m1",
          state: "dispatched",
          jobId: 42,
        }),
        workspaceId: "w1",
      },
    ]);
    expect(state.data.has(`wait:${routeId}`)).toBe(false);
  });

  test("a slot that frees before the job is queued holds the route for it", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    running = 0;
    await router.alarm();
    expect(run).not.toHaveBeenCalled();
    // The usual hand-off from here: the queued webhook claims the route.
    expect(await router.claim(routeId, queued(1, 42))).toMatchObject({
      id: routeId,
      machineId: "m1",
      state: "dispatched",
    });
  });

  test("first in line gets the next slot, ahead of a new pick", async () => {
    const first = (await router.route(job(1))).runner!.slice(3);
    const second = (await router.route(job(2))).runner!.slice(3);
    await router.claim(first, queued(1, 41));
    await router.claim(second, queued(2, 42));
    running = 0;
    const third = await router.route(job(3));
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: first, jobId: 41 });
    // The second still waits, and the new pick waits behind it.
    expect(third.runner).toMatch(/^rr-/);
    expect(state.data.has(`wait:${second}`)).toBe(true);
    expect(state.data.has(`wait:${third.runner!.slice(3)}`)).toBe(true);
    // The first job's end frees the slot for the second.
    await router.release(first);
    await router.alarm();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].route).toMatchObject({ id: second, jobId: 42 });
  });

  test("a job that ends while it waits leaves the line", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    // Another run's job can't take it out.
    await router.dropWaiting(routeId, queued(2, 43));
    expect(state.data.has(`wait:${routeId}`)).toBe(true);
    await router.dropWaiting(routeId, queued(1, 42));
    expect(state.data.has(`wait:${routeId}`)).toBe(false);
    running = 0;
    await router.alarm();
    expect(run).not.toHaveBeenCalled();
  });

  test("a skipped job on the label doesn't lose the place of the job that runs", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    // GitHub reports the skipped one first.
    await router.dropWaiting(routeId, queued(1, 41));
    // Its own late `queued` doesn't get it a machine either.
    expect(await router.claim(routeId, queued(1, 41))).toBeNull();
    // It may have been the only one, so a free machine isn't held for it.
    running = 0;
    await router.alarm();
    expect((await router.line()).jobs).toEqual([]);
    expect([...state.data.keys()]).not.toContain(`route:${routeId}`);
    expect(await router.claim(routeId, queued(1, 42))).toBe("waiting");
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: routeId, jobId: 42 });
  });

  describe("a job GitHub queues again once its environment lets it go", () => {
    let routeId: string;

    beforeEach(async () => {
      github.jobStatus.mockReset().mockResolvedValue("queued");
      stillSent.mockReset().mockResolvedValue(true);
      running = 0;
      routeId = (await router.route(job(1))).runner!.slice(3);
      await router.claim(routeId, queued(1, 42));
      await router.release(routeId);
    });

    test("is left to the runner its machine started", async () => {
      expect(await router.claim(routeId, queued(1, 42))).toBe("already_sent");
      expect(stillSent).toHaveBeenCalledWith(routeId, 42);
      expect(run).not.toHaveBeenCalled();
      // Another job on the label still gets nothing.
      expect(await router.claim(routeId, queued(1, 43))).toBeNull();
    });

    test("gets another runner when that one is over", async () => {
      stillSent.mockResolvedValue(false);
      expect(await router.claim(routeId, queued(1, 42))).toBe("waiting");
      expect(forgetSent).toHaveBeenCalledWith(routeId);
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]![0].route).toMatchObject({ id: routeId, jobId: 42 });
    });

    test("gets one runner when the webhook comes twice at once", async () => {
      stillSent.mockResolvedValue(false);
      // Both ask GitHub before either puts the job back in line.
      let asked = 0;
      let both!: () => void;
      const done = new Promise<void>((resolve) => (both = resolve));
      github.jobStatus.mockImplementation(async () => {
        if (++asked === 2) both();
        await done;
        return "queued";
      });
      // One at a time, as a Durable Object runs them.
      let last: Promise<unknown> = Promise.resolve();
      const blockConcurrencyWhile = <T>(fn: () => Promise<T>) => {
        const next = last.then(fn);
        last = next;
        return next;
      };
      const locked = new Router({ ...state.ctx, blockConcurrencyWhile } as never, env);
      const claims = [1, 2].map(() => locked.claim(routeId, queued(1, 42)));
      expect((await Promise.all(claims)).toSorted()).toEqual(["already_sent", "waiting"]);
      expect(run).toHaveBeenCalledOnce();
    });

    test("waits its full day in line after a long approval", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        stillSent.mockResolvedValue(false);
        running = 1;
        vi.advanceTimersByTime(23.5 * 60 * 60_000);
        expect(await router.claim(routeId, queued(1, 42))).toBe("waiting");
        vi.advanceTimersByTime(60 * 60_000);
        await router.alarm();
        expect(state.data.has(`wait:${routeId}`)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    test("gets no runner when GitHub says it already ran", async () => {
      stillSent.mockResolvedValue(false);
      github.jobStatus.mockResolvedValue("completed");
      expect(await router.claim(routeId, queued(1, 42))).toBe("already_sent");
      expect(run).not.toHaveBeenCalled();
      expect(state.data.has(`wait:${routeId}`)).toBe(false);
    });
  });

  test("a re-run of failed jobs on its old label waits for a full machine too", async () => {
    const now = Date.now();
    for (const sql of [
      "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (1, 7, 'leonel/cabal', true, ?1, ?1, ?1)",
      "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner, skipped, not_in_order, machine, github, hosted, started_by_id, started_by_login, triggered_by_id, triggered_by_login, created_at) values ('w1', 1, 5, 1, 'machine', 'rr-0123456789ab', '[]', '[]', '[\"self-hosted\"]', '[]', '{}', 500, 'leonel', 500, 'leonel', ?1)",
      "insert into workflow_run (id, run_attempt, installation_id, repository_id, repository_full_name, event, started_by_id, started_by_login, triggered_by_id, triggered_by_login, head_sha, status, github_updated_at, created_at, updated_at) values (5, 2, 7, 1, 'leonel/cabal', 'push', 500, 'leonel', 500, 'leonel', 'abc', 'in_progress', ?1, ?1, ?1)",
    ])
      await env.DB.prepare(sql).bind(now).run();
    const rerun = {
      ...queued(5, 77),
      runAttempt: 2,
      workspaceId: "w1",
      installationId: 7,
      repo: "leonel/cabal",
    };
    expect(await router.reroute("0123456789ab", rerun)).toBe("waiting");
    // A redelivered `queued` webhook finds it in line.
    expect(await router.claim("0123456789ab", queued(5, 77))).toBe("waiting");
    running = 0;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({
      id: "0123456789ab",
      jobId: 77,
      runAttempt: 2,
      state: "dispatched",
    });
  });

  test("a job waiting for a busy machine keeps waiting", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const routeId = (await router.route(job(1))).runner!.slice(3);
      await router.claim(routeId, queued(1, 42));
      await router.alarm();
      vi.advanceTimersByTime(60 * 60_000);
      await router.alarm();
      expect(state.data.has(`wait:${routeId}`)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("another run's job can't claim a waiting label", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    expect(await router.claim(routeId, queued(2, 42))).toBeNull();
  });

  test("holds a job waiting for a full machine, and a live route its job claimed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Waiting for the full machine: still the Router's, before and after its queued webhook.
      const waiting = (await router.route(job(1))).runner!.slice(3);
      expect(await router.holds(waiting, queued(1, 42))).toBe(true);
      await router.claim(waiting, queued(1, 42));
      expect(await router.holds(waiting, queued(1, 42))).toBe(true);
      // Not for another job of the run, or another run's.
      expect(await router.holds(waiting, queued(1, 43))).toBe(false);
      expect(await router.holds(waiting, queued(2, 42))).toBe(false);
      await router.dropWaiting(waiting, queued(1, 42));
      expect(await router.holds(waiting, queued(1, 42))).toBe(false);

      running = 0;
      const routed = (await router.route(job(3))).runner!.slice(3);
      await router.claim(routed, queued(3, 44));
      expect(await router.holds(routed, queued(3, 44))).toBe(true);
      expect(await router.holds(routed, queued(3, 45))).toBe(false);
      // Once its machine had time to get it, only the machine can say.
      vi.advanceTimersByTime(36 * 60_000);
      expect(await router.holds(routed, queued(3, 44))).toBe(false);
      connecting.mockResolvedValueOnce(true);
      expect(await router.holds(routed, queued(3, 44))).toBe(true);
      // Past a day the route is gone.
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(await router.holds(routed, queued(3, 44))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("holds a job its machine started only while its runner may be connecting", async () => {
    running = 0;
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    await router.release(routeId);
    connecting.mockResolvedValueOnce(true);
    expect(await router.holds(routeId, queued(1, 42))).toBe(true);
    expect(connecting).toHaveBeenCalledWith(routeId, 42);
    expect(await router.holds(routeId, queued(1, 42))).toBe(false);
    expect(await router.holds("0123456789ab", queued(1, 42))).toBe(false);
  });
});

describe("Router: GitHub's API limit", () => {
  let router: InstanceType<typeof Router>;
  // Started by someone other than the machine's owner, so a machine shared with anyone needs to
  // know its owner can read the repo.
  const someoneElse = { id: 501, login: "atticus" };
  const othersJob = (machine: string[]) => ({
    ...job(1),
    ...relayInputs({ machine }),
    startedBy: someoneElse,
    triggeredBy: someoneElse,
  });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.userCanReadRepo.mockReset();
    const testEnv = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'leonel', 'User', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Leonel', 'l@example.com', true, ?1, ?1)`,
      "insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a1', '500', 'github', 'u1', ?1, ?1)",
      "insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, created_at, updated_at) values ('m1', 'w1', 'u1', 'ci-runner', 'linux', 'x64', 'hash', 'connect', 'anyone', ?1, ?1)",
    ])
      await testEnv.DB.prepare(sql).bind(now).run();
    const env = {
      ...testEnv,
      MACHINE_LINK: {
        getByName: () => ({
          status: async () => ({
            online: true,
            state: "idle",
            connectedAt: now,
            slots: 1,
            running: 0,
          }),
          reserve: async () => true,
        }),
      },
    } as unknown as Env;
    router = new Router(memoryState().ctx as never, env);
  });

  test("a machine kept out by the limit says so, instead of no idle machine", async () => {
    github.userCanReadRepo.mockRejectedValue(
      new GitHubRateLimitError("GET /user/500 failed with 403"),
    );
    const decision = await router.route(othersJob(["self-hosted"]));
    expect(decision.runner).toBeNull();
    expect(decision.skipped).toContainEqual({ key: "machine", reason: "github_rate_limited" });
  });

  test("other GitHub failures still read as no idle machine", async () => {
    github.userCanReadRepo.mockRejectedValue(new Error("GET /user/500 failed with 502"));
    const decision = await router.route(othersJob(["self-hosted"]));
    expect(decision.skipped).toContainEqual({ key: "machine", reason: "no_machine" });
  });

  test("GitHub isn't asked about a machine without the job's labels", async () => {
    github.userCanReadRepo.mockResolvedValue(true);
    const decision = await router.route(othersJob(["self-hosted", "gpu"]));
    expect(github.userCanReadRepo).not.toHaveBeenCalled();
    expect(decision.skipped).toContainEqual({ key: "machine", reason: "no_machine" });
  });

  test("an owner who can read the repo still gets the job", async () => {
    github.userCanReadRepo.mockResolvedValue(true);
    const decision = await router.route(othersJob(["self-hosted"]));
    expect(decision.runner).toMatch(/^rr-/);
  });
});

describe("Router: runners added from a repo", () => {
  const setSkipped = vi.fn(async () => {});
  let router: InstanceType<typeof Router>;
  let state: ReturnType<typeof memoryState>;
  let db: Env["DB"];

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const env = await createTestEnv();
    env.MACHINE_LINK = { getByName: () => ({ setSkipped }) } as unknown as Env["MACHINE_LINK"];
    setSkipped.mockClear();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'leonel', 'User', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      // Registered on leonel/cabal (repository id 1).
      `insert into machine (id, workspace_id, name, os, arch, source, sharing, installation_id, github_runner_id, github_repository_id, routing_label, github_labels, created_at, updated_at) values ('gh1', 'w1', 'mighty-m1', 'macos', 'arm64', 'github', 'anyone', 7, 21, 1, 'rr-runner-0a1b2c3d', '["self-hosted","macOS","ARM64","rr-runner-0a1b2c3d"]', ?1, ?1)`,
    ])
      await env.DB.prepare(sql).bind(now).run();
    github.listRunners.mockReset().mockResolvedValue([
      {
        id: 21,
        name: "mighty-m1",
        os: "macOS",
        status: "online",
        busy: false,
        ephemeral: false,
        labels: ["self-hosted", "macOS", "ARM64", "rr-runner-0a1b2c3d"],
      },
    ]);
    db = env.DB;
    state = memoryState();
    router = new Router({ ...state.ctx, id: { name: "w1" } } as never, env);
  });

  test("its own repo's job goes to it, by its routing label", async () => {
    const decision = await router.route(job(1));
    expect(decision.runner).toBe("rr-runner-0a1b2c3d");
    expect(github.listRunners).toHaveBeenCalledWith("ghs_test", {
      kind: "repo",
      repo: "leonel/cabal",
    });
  });

  describe("while GitHub has an older job queued on its plain labels", () => {
    beforeEach(async () => {
      await db
        .prepare(
          `insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, queued_at, created_at, updated_at) values (500, 7, 1, 'leonel/cabal', 50, 1, 'check', '["self-hosted","macOS"]', ?1, ?1, ?1)`,
        )
        .bind(Date.now() - 60_000)
        .run();
    });

    test("its idle runner counts as taken, so the job goes to the fallback", async () => {
      const decision = await router.route({
        ...job(15),
        ...relayInputs({ machine: ["self-hosted"], github: ["macos-latest"] }),
      });
      expect(decision.runner).toBe("macos-latest");
    });

    test("one that started, or that a routing label sent, leaves it free", async () => {
      await db
        .prepare("update job_timing set started_at = ?1 where id = 500")
        .bind(Date.now())
        .run();
      await db
        .prepare(
          `insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, queued_at, created_at, updated_at) values (501, 7, 1, 'leonel/cabal', 51, 1, 'build', '["rr-runner-0a1b2c3d"]', ?1, ?1, ?1)`,
        )
        .bind(Date.now())
        .run();
      expect((await router.route(job(16))).runner).toBe("rr-runner-0a1b2c3d");
    });
  });

  test("with a second idle runner, a job asks for the label both share", async () => {
    await db
      .prepare(
        `insert into machine (id, workspace_id, name, os, arch, source, sharing, installation_id, github_runner_id, github_repository_id, routing_label, github_labels, created_at, updated_at) values ('gh2', 'w1', 'mighty-m2', 'macos', 'arm64', 'github', 'anyone', 7, 22, 1, 'rr-runner-1a2b3c4d', '["self-hosted","macOS","ARM64","rr-runner-1a2b3c4d"]', ?1, ?1)`,
      )
      .bind(Date.now())
      .run();
    const idle = (id: number, name: string, label: string) => ({
      id,
      name,
      os: "macOS",
      status: "online",
      busy: false,
      ephemeral: false,
      labels: ["self-hosted", "macOS", "ARM64", label],
    });
    github.listRunners.mockResolvedValue([
      idle(21, "mighty-m1", "rr-runner-0a1b2c3d"),
      idle(22, "mighty-m2", "rr-runner-1a2b3c4d"),
    ]);
    github.addRunnerLabels.mockReset().mockResolvedValue(undefined);
    const decision = await router.route(job(17));
    expect(decision.runner).toMatch(/^rr-pool-[0-9a-f]{8}$/);
    expect(decision).not.toHaveProperty("waited");
    expect(github.addRunnerLabels).toHaveBeenCalledTimes(2);
    expect(await router.claimPool(decision.runner!, queued(17, 170))).toMatchObject({
      jobId: 170,
    });
  });

  describe("while it's busy", () => {
    beforeEach(() => {
      github.listRunners.mockResolvedValue([
        {
          id: 21,
          name: "mighty-m1",
          os: "macOS",
          status: "online",
          busy: true,
          ephemeral: false,
          labels: ["self-hosted", "macOS", "ARM64", "rr-runner-0a1b2c3d"],
        },
      ]);
    });

    test("a job nothing else takes queues on GitHub for it, by its routing label", async () => {
      const decision = await router.route(job(7));
      expect(decision).toMatchObject({
        runner: "rr-runner-0a1b2c3d",
        step: "machine",
        waited: true,
      });
      // Nothing waits in the Router's line, which can't hand a job to this runner.
      expect([...state.data.keys()].filter((key) => key.startsWith("wait:"))).toEqual([]);
    });

    test("a job with a fallback still goes to the fallback", async () => {
      const decision = await router.route({
        ...job(8),
        ...relayInputs({ machine: ["self-hosted"], github: ["macos-latest"] }),
      });
      expect(decision.runner).toBe("macos-latest");
    });
  });

  describe("with a second runner, both busy", () => {
    const busyRunner = (id: number, name: string, label: string, more: string[] = []) => ({
      id,
      name,
      os: "macOS",
      status: "online",
      busy: true,
      ephemeral: false,
      labels: ["self-hosted", "macOS", "ARM64", label, ...more],
    });

    beforeEach(async () => {
      await db
        .prepare(
          `insert into machine (id, workspace_id, name, os, arch, source, sharing, installation_id, github_runner_id, github_repository_id, routing_label, github_labels, created_at, updated_at) values ('gh2', 'w1', 'mighty-m2', 'macos', 'arm64', 'github', 'anyone', 7, 22, 1, 'rr-runner-1a2b3c4d', '["self-hosted","macOS","ARM64","rr-runner-1a2b3c4d"]', ?1, ?1)`,
        )
        .bind(Date.now())
        .run();
      github.listRunners.mockResolvedValue([
        busyRunner(21, "mighty-m1", "rr-runner-0a1b2c3d"),
        busyRunner(22, "mighty-m2", "rr-runner-1a2b3c4d"),
      ]);
      github.addRunnerLabels.mockReset().mockResolvedValue(undefined);
    });

    test("a job queues on a label both share, so whichever frees first takes it", async () => {
      const decision = await router.route(job(9));
      expect(decision.runner).toMatch(/^rr-pool-[0-9a-f]{8}$/);
      expect(decision).toMatchObject({ waited: true });
      const scope = { kind: "repo", repo: "leonel/cabal" };
      expect(github.addRunnerLabels).toHaveBeenCalledWith("ghs_test", scope, 21, [decision.runner]);
      expect(github.addRunnerLabels).toHaveBeenCalledWith("ghs_test", scope, 22, [decision.runner]);

      // Its queued webhook claims the route by the pool label, not by either runner's own label.
      const queuedJob = queued(9, 90);
      expect(await router.claimRunner("gh1", queuedJob)).toBeNull();
      expect(await router.claimRunner("gh2", queuedJob)).toBeNull();
      expect(await router.claimPool(decision.runner!, queuedJob)).toMatchObject({ jobId: 90 });
      expect(await router.releasePoolJob(decision.runner!, queuedJob)).toBe(true);
    });

    test("runners that already carry the label aren't labelled again", async () => {
      const label = (await router.route(job(10))).runner!;
      github.listRunners.mockResolvedValue([
        busyRunner(21, "mighty-m1", "rr-runner-0a1b2c3d", [label]),
        busyRunner(22, "mighty-m2", "rr-runner-1a2b3c4d", [label]),
      ]);
      github.addRunnerLabels.mockClear();
      // A fresh Router, so it reads the runners again.
      const again = new Router(
        { ...memoryState().ctx, id: { name: "w1" } } as never,
        {
          DB: db,
          MACHINE_LINK: { getByName: () => ({ setSkipped }) },
        } as never,
      );
      expect((await again.route(job(11))).runner).toBe(label);
      expect(github.addRunnerLabels).not.toHaveBeenCalled();
    });

    test("the first runner gets a new label before the others, since GitHub can't create it twice at once", async () => {
      let created = false;
      let creating = false;
      github.addRunnerLabels.mockImplementation(async () => {
        if (!created && creating) throw new Error("Failed to create label");
        creating = true;
        await new Promise((resolve) => setTimeout(resolve, 0));
        created = true;
      });
      const [one, other] = await Promise.all([router.route(job(13)), router.route(job(14))]);
      expect(one.runner).toMatch(/^rr-pool-[0-9a-f]{8}$/);
      expect(other.runner).toBe(one.runner);
      expect(github.addRunnerLabels).toHaveBeenCalledTimes(2);
    });

    test("when GitHub refuses the label, the job queues on one runner's own label", async () => {
      github.addRunnerLabels.mockRejectedValue(new Error("nope"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect((await router.route(job(12))).runner).toMatch(/^rr-runner-/);
    });
  });

  test("pausing it ends the jobs queued on its own label, so they're routed again", async () => {
    const endJob = vi.fn(async () => true);
    const env = {
      DB: db,
      MACHINE_LINK: { getByName: () => ({ setSkipped }) },
      STRANDED_JOB: { getByName: () => ({ start: endJob }) },
    } as never;
    const paused = new Router({ ...memoryState().ctx, id: { name: "w1" } } as never, env);
    const label = (await paused.route(job(13))).runner!;
    expect(label).toBe("rr-runner-0a1b2c3d");
    const route = await paused.claimRunner("gh1", queued(13, 130));
    // A second route whose job hasn't been queued yet: it's let go without ending anything.
    await paused.route(job(14));
    await paused.runnerPaused("gh1");
    expect(endJob).toHaveBeenCalledOnce();
    expect(endJob).toHaveBeenCalledWith({
      routeId: route!.id,
      jobId: 130,
      installationId: 7,
      repo: "leonel/cabal",
      reason: "paused",
      label,
      machineId: "gh1",
    });
    expect(await paused.claimRunner("gh1", queued(14, 140))).toBeNull();
  });

  describe("a job it doesn't start", () => {
    const MINUTE = 60_000;
    const label = "rr-runner-0a1b2c3d";
    const withFallback = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ machine: ["self-hosted"], github: ["macos-latest"] }),
    });
    const runner = (status: string, busy: boolean) => [
      {
        id: 21,
        name: "mighty-m1",
        os: "macOS",
        status,
        busy,
        ephemeral: false,
        labels: ["self-hosted", "macOS", "ARM64", label],
      },
    ];
    const endJob = vi.fn(async (_work: { jobId: number; reason: string }) => true);
    // The StrandedJobs asked for, by name.
    let names: string[] = [];
    let watching: InstanceType<typeof Router>;

    const open = () =>
      new Router(
        { ...state.ctx, id: { name: "w1" } } as never,
        {
          DB: db,
          MACHINE_LINK: { getByName: () => ({ setSkipped }) },
          STRANDED_JOB: { getByName: (name: string) => (names.push(name), { start: endJob }) },
        } as never,
      );

    // The run's relay and where it sent the job, as the webhooks and the pick store them.
    async function recordRelay(runId: number, relays = 1) {
      const now = Date.now();
      for (let i = 0; i < relays; i++) {
        await db
          .prepare(
            `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, head_sha, kind, name, labels, status, conclusion, github_created_at, created_at, updated_at) values (?2, 7, 1, 'leonel/cabal', ?3, 1, 'abc', 'pick', 'relay', '["relayrunner"]', 'completed', 'success', ?1, ?1, ?1)`,
          )
          .bind(now, runId * 100 + i, runId)
          .run();
        await db
          .prepare(
            `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner, skipped, not_in_order, machine, github, created_at) values ('w1', 1, ?2, 1, 'machine', ?3, '[]', '[]', '[]', '[]', ?1)`,
          )
          .bind(now, runId, label)
          .run();
      }
    }

    // Moves the clock a minute at a time, with the alarm at each.
    async function pass(minutes: number) {
      for (let i = 0; i < minutes; i++) {
        vi.setSystemTime(Date.now() + MINUTE);
        await watching.alarm();
      }
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      endJob.mockClear();
      names = [];
      watching = open();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function send(runId: number, sent: ReturnType<typeof job>) {
      expect((await watching.route(sent)).runner).toBe(label);
      await watching.claimRunner("gh1", queued(runId, runId * 10));
      // Another job on its plain labels got there first.
      github.listRunners.mockResolvedValue(runner("online", true));
    }

    test("moves to the fallback after 5 minutes", async () => {
      await recordRelay(30);
      await send(30, withFallback(30));
      expect(state.alarm()).toBe(Date.now() + MINUTE);
      await pass(4);
      expect(endJob).not.toHaveBeenCalled();
      await pass(1);
      expect(endJob).toHaveBeenCalledExactlyOnceWith({
        routeId: expect.any(String),
        jobId: 300,
        installationId: 7,
        repo: "leonel/cabal",
        reason: "not_started",
        label,
        machineId: "gh1",
      });
      // Its `completed` webhook ends the watch.
      await watching.releaseRunnerJob("gh1", queued(30, 300));
      await pass(10);
      expect(endJob).toHaveBeenCalledOnce();
    });

    test("one that couldn't be ended is tried again, three times at most", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await recordRelay(37);
      await send(37, withFallback(37));
      endJob.mockRejectedValueOnce(new Error("overloaded"));
      await pass(30);
      expect(names).toEqual([
        expect.stringMatching(/:370$/),
        expect.stringMatching(/:370:2$/),
        expect.stringMatching(/:370:3$/),
      ]);
    });

    test("keeps waiting when the only later step has a limit, which may be used up", async () => {
      await db
        .prepare("update workspace set runner_order = ?1 where id = 'w1'")
        .bind(
          JSON.stringify({
            version: 1,
            steps: [{ key: "machine" }, { key: "github", limit: { percent: 80 } }],
          }),
        )
        .run();
      await recordRelay(38);
      await send(38, withFallback(38));
      await pass(10);
      expect(endJob).not.toHaveBeenCalled();
    });

    test("stops being checked once it started, though its webhooks came out of order", async () => {
      await send(39, job(39));
      await db
        .prepare(
          `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, head_sha, kind, name, labels, status, github_created_at, created_at, updated_at) values (390, 7, 1, 'leonel/cabal', 39, 1, 'abc', 'job', 'build', '[]', 'completed', ?1, ?1, ?1)`,
        )
        .bind(Date.now())
        .run();
      github.listRunners.mockResolvedValue(runner("offline", false));
      await pass(10);
      expect(endJob).not.toHaveBeenCalled();
    });

    test("keeps waiting with no fallback, or when its relay can't be re-run", async () => {
      await recordRelay(31);
      await send(31, job(31));
      await pass(20);
      expect(endJob).not.toHaveBeenCalled();
      await watching.releaseRunnerJob("gh1", queued(31, 310));

      github.listRunners.mockResolvedValue(runner("online", false));
      vi.setSystemTime(Date.now() + MINUTE);
      await recordRelay(32, 2);
      await send(32, withFallback(32));
      await pass(20);
      expect(endJob).not.toHaveBeenCalled();
    });

    test("keeps waiting while another job is queued on the label", async () => {
      await recordRelay(33);
      await send(33, withFallback(33));
      await db
        .prepare(
          `insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, queued_at, created_at, updated_at) values (900, 7, 1, 'leonel/cabal', 90, 2, 'build', '["rr-runner-0a1b2c3d"]', ?1, ?1, ?1)`,
        )
        .bind(Date.now())
        .run();
      await pass(10);
      expect(endJob).not.toHaveBeenCalled();
      await db.prepare("update job_timing set started_at = ?1").bind(Date.now()).run();
      await pass(1);
      expect(endJob).toHaveBeenCalledOnce();
    });

    test("ends once the runner has been offline for 5 minutes, with no fallback", async () => {
      await send(34, job(34));
      github.listRunners.mockResolvedValue(runner("offline", false));
      await pass(3);
      // GitHub failing to answer doesn't start the wait over; the runner coming back does.
      vi.spyOn(console, "warn").mockImplementation(() => {});
      github.listRunners.mockRejectedValueOnce(new Error("down"));
      await pass(1);
      github.listRunners.mockResolvedValue(runner("online", true));
      await pass(1);
      github.listRunners.mockResolvedValue(runner("offline", false));
      await pass(5);
      expect(endJob).not.toHaveBeenCalled();
      await pass(1);
      expect(endJob).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ jobId: 340, reason: "no_machine", label }),
      );
    });

    describe("on a label two runners share", () => {
      const pooled = (id: number, status: string, labels: string[]) => ({
        ...runner(status, status === "online")[0],
        id,
        name: `mighty-m${id - 20}`,
        labels: ["self-hosted", "macOS", "ARM64", ...labels],
      });

      // Queues a job on the pool label, with a later step that could take it, and returns the label.
      async function sendToPool(runId: number) {
        await db
          .prepare(
            `insert into machine (id, workspace_id, name, os, arch, source, sharing, installation_id, github_runner_id, github_repository_id, routing_label, github_labels, created_at, updated_at) values ('gh2', 'w1', 'mighty-m2', 'macos', 'arm64', 'github', 'anyone', 7, 22, 1, 'rr-runner-1a2b3c4d', '["self-hosted","macOS","ARM64","rr-runner-1a2b3c4d"]', ?1, ?1)`,
          )
          .bind(Date.now())
          .run();
        github.addRunnerLabels.mockReset().mockResolvedValue(undefined);
        github.listRunners.mockResolvedValue([
          { ...pooled(21, "online", [label]), busy: false },
          { ...pooled(22, "online", ["rr-runner-1a2b3c4d"]), busy: false },
        ]);
        const pool = (await watching.route(withFallback(runId))).runner!;
        expect(pool).toMatch(/^rr-pool-[0-9a-f]{8}$/);
        await watching.claimPool(pool, queued(runId, runId * 10));
        return pool;
      }

      test("waits while either is online, then ends once both were offline for 5 minutes", async () => {
        const pool = await sendToPool(50);
        github.listRunners.mockResolvedValue([
          pooled(21, "offline", [pool]),
          pooled(22, "online", [pool]),
        ]);
        await pass(20);
        expect(endJob).not.toHaveBeenCalled();
        github.listRunners.mockResolvedValue([
          pooled(21, "offline", [pool]),
          pooled(22, "offline", [pool]),
        ]);
        await pass(5);
        expect(endJob).not.toHaveBeenCalled();
        await pass(1);
        expect(endJob).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ jobId: 500, reason: "no_machine", label: pool }),
        );
      });

      test("a job sent to it since holds off the end until that one waited 5 minutes too", async () => {
        const pool = await sendToPool(53);
        const offline = [pooled(21, "offline", [pool]), pooled(22, "offline", [pool])];
        github.listRunners.mockResolvedValue(offline);
        await pass(4);
        // They came back for a moment, between two checks.
        vi.setSystemTime(Date.now() + MINUTE / 2);
        github.listRunners.mockResolvedValue([
          { ...pooled(21, "online", [pool, label]), busy: false },
          { ...pooled(22, "online", [pool, "rr-runner-1a2b3c4d"]), busy: false },
        ]);
        expect((await watching.route(withFallback(54))).runner).toBe(pool);
        await watching.claimPool(pool, queued(54, 540));
        github.listRunners.mockResolvedValue(offline);
        await pass(4);
        expect(endJob).not.toHaveBeenCalled();
        await pass(2);
        expect(endJob).toHaveBeenCalled();
      });

      test("only asks GitHub where its runners are registered", async () => {
        const pool = await sendToPool(55);
        github.listRunners.mockImplementation(async (_: string, scope: { kind: string }) => {
          if (scope.kind === "org") throw new Error("Resource not accessible by integration");
          return [pooled(21, "offline", [pool]), pooled(22, "offline", [pool])];
        });
        await pass(6);
        expect(endJob).toHaveBeenCalledOnce();
      });

      test("a runner without the label, such as a paused one, and one ending jobs don't count", async () => {
        const pool = await sendToPool(51);
        github.listRunners.mockResolvedValue([
          { ...pooled(23, "online", [pool]), name: "relayrunner-end-0123456789ab-m1" },
          pooled(21, "online", []),
          pooled(22, "offline", [pool]),
        ]);
        await pass(6);
        expect(endJob).toHaveBeenCalledOnce();
      });

      test("isn't ended while GitHub can't be asked, or once it started", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const pool = await sendToPool(52);
        github.listRunners.mockRejectedValue(new Error("down"));
        await pass(10);
        await watching.releasePoolJob(pool, queued(52, 520));
        github.listRunners.mockResolvedValue([]);
        await pass(10);
        expect(endJob).not.toHaveBeenCalled();
      });
    });

    test("isn't ended when GitHub can't be asked, or once it started", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await send(35, job(35));
      github.listRunners.mockRejectedValue(new Error("down"));
      await pass(10);
      await watching.releaseRunnerJob("gh1", queued(35, 350));
      github.listRunners.mockResolvedValue(runner("offline", false));
      await pass(10);
      expect(endJob).not.toHaveBeenCalled();
    });
  });

  test("another repo's job never goes to it", async () => {
    const decision = await router.route({ ...job(2), repositoryId: 2, repo: "leonel/other" });
    expect(decision.runner).toBeNull();
    expect(decision.skipped).toContainEqual({ key: "machine", reason: "no_machine" });
    expect(github.listRunners).not.toHaveBeenCalled();
  });

  describe("when its disk fills up", () => {
    const withGithub = (runId: number) => ({
      ...job(runId),
      ...relayInputs({ machine: ["self-hosted"], github: ["macos-latest"] }),
    });

    test("jobs skip it for the next step, then try it again once its trial is due", async () => {
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      const skipped = await router.route(withGithub(3));
      expect(skipped.runner).toBe("macos-latest");
      expect(skipped.skipped).toEqual([
        {
          key: "machine",
          reason: "machine_unhealthy",
          unhealthyMachines: [
            {
              machine: "mighty-m1",
              cause: "disk_full",
              failures: 1,
              retryAt: expect.any(Number),
            },
          ],
        },
      ]);
      expect(await router.unhealthyMachines()).toMatchObject({ gh1: { cause: "disk_full" } });
      // The machine hears it's skipped, for the Mac app.
      expect(setSkipped).toHaveBeenLastCalledWith("gh1", "w1", {
        cause: "disk_full",
        failures: 1,
        retryAt: expect.any(Number),
      });
      vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
      try {
        expect((await router.route(withGithub(4))).runner).toBe("rr-runner-0a1b2c3d");
      } finally {
        vi.useRealTimers();
      }
    });

    test("still takes a job nothing else can", async () => {
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      expect((await router.route(job(6))).runner).toBe("rr-runner-0a1b2c3d");
    });

    test("a job past setup puts it back", async () => {
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      await router.machineJobEnded("gh1", { passed: true });
      expect((await router.route(withGithub(7))).runner).toBe("rr-runner-0a1b2c3d");
      expect(await router.unhealthyMachines()).toEqual({});
      expect(setSkipped).toHaveBeenLastCalledWith("gh1", "w1", null);
    });

    test("Try again now sends it the next job as its trial", async () => {
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      await router.clearMachineHealth("gh1");
      expect((await router.route(withGithub(8))).runner).toBe("rr-runner-0a1b2c3d");
      // Still listed until that job gets past setup.
      expect(await router.unhealthyMachines()).toMatchObject({ gh1: { cause: "disk_full" } });
    });

    test("its health issue says so when the disk fills up after failed setups", async () => {
      for (let i = 0; i < 3; i++)
        await router.machineJobEnded("gh1", { passed: false, diskFull: false });
      const issue = () =>
        db
          .prepare("select error, failures from health_issue where key = ?1")
          .bind("machine:w1:gh1")
          .first();
      expect(await issue()).toEqual({ error: "its last 3 jobs failed in setup", failures: 1 });
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      expect(await issue()).toEqual({ error: "its disk is full", failures: 1 });
    });

    test("opens a health issue when it trips and clears it once a job gets past setup", async () => {
      const issue = () =>
        db
          .prepare("select kind, error, cleared_at from health_issue where key = ?1")
          .bind("machine:w1:gh1")
          .first();
      await router.machineJobEnded("gh1", { passed: false, diskFull: true });
      expect(await issue()).toEqual({
        kind: "machine",
        error: "its disk is full",
        cleared_at: null,
      });
      await router.machineJobEnded("gh1", { passed: true });
      expect(await issue()).toMatchObject({ cleared_at: expect.any(Number) });
    });
  });
});

describe("Router: a machine that goes offline after the pick", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let router: InstanceType<typeof Router>;
  let online: boolean;
  const run = vi.fn(async (_work: { route: Record<string, unknown> }) =>
    online ? "sent" : "offline",
  );
  const dropHold = vi.fn();
  const endJob = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    online = true;
    run.mockClear();
    dropHold.mockClear();
    endJob.mockClear();
    const testEnv = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'leonel', 'User', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Leonel', 'l@example.com', true, ?1, ?1)`,
      "insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a1', '500', 'github', 'u1', ?1, ?1)",
      "insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, created_at, updated_at) values ('m1', 'w1', 'u1', 'ci-runner', 'linux', 'x64', 'hash', 'connect', 'only_me', ?1, ?1)",
    ])
      await testEnv.DB.prepare(sql).bind(now).run();
    env = {
      ...testEnv,
      MACHINE_LINK: {
        getByName: () => ({
          status: async () =>
            online
              ? { online: true, state: "idle", connectedAt: now, slots: 1, running: 0 }
              : { online: false, state: null, connectedAt: null, slots: 1, running: 0 },
          reserve: async () => online,
          run,
          dropHold,
        }),
      },
      STRANDED_JOB: { getByName: () => ({ start: endJob }) },
    } as unknown as Env;
    state = memoryState();
    router = new Router(state.ctx as never, env);
  });

  test("the job waits in line and goes out once the machine is back", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    expect(await router.claim(routeId, queued(1, 42))).toMatchObject({ state: "dispatched" });
    // The hand-off found the machine gone.
    online = false;
    await router.requeue(routeId);
    expect(state.data.has(`route:${routeId}`)).toBe(false);
    expect(state.data.get(`wait:${routeId}`)).toMatchObject({ jobId: 42 });
    expect(dropHold).toHaveBeenCalledWith(routeId);
    expect(run).not.toHaveBeenCalled();
    online = true;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: routeId, jobId: 42 });
    expect(state.data.has(`wait:${routeId}`)).toBe(false);
  });

  test("a late answer about a machine doesn't take the job from the one that has it now", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    const route = await router.claim(routeId, queued(1, 42));
    const { machineId, createdAt } = route as { machineId: string; createdAt: number };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_000 });
    try {
      // Two deliveries found the machine changed. The first one's requeue sends the job again.
      const answer = { sentFor: { machineId, createdAt }, result: "wrong_place" as const };
      await router.requeue(routeId, answer);
      await router.requeue(routeId, answer);
      await router.requeueSent(routeId, 42, machineId, { interrupted: true, routedAt: createdAt });
      expect(run).toHaveBeenCalledOnce();
      expect(state.data.has(`route:${routeId}`)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a job goes back in line with an alarm even when its machine's object fails", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    online = false;
    dropHold.mockRejectedValueOnce(new Error("Durable Object reset"));
    await router.requeue(routeId);
    expect(state.data.get(`wait:${routeId}`)).toMatchObject({ jobId: 42 });
    expect(state.alarm()).not.toBeNull();
  });

  test("a job whose send our restart cut off isn't counted as a try, however often", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    for (let i = 0; i < 4; i++) await router.requeueSent(routeId, 42, "m1", { interrupted: true });
    expect(run).toHaveBeenCalledTimes(4);
    expect(endJob).not.toHaveBeenCalled();
  });

  test("duplicate cancellation while disconnected frees the slot for the next job", async () => {
    const first = (await router.route(job(1))).runner!.slice(3);
    await router.claim(first, queued(1, 42));
    online = false;
    await router.requeue(first);
    await router.requeue(first);
    expect(dropHold).toHaveBeenCalledExactlyOnceWith(first);
    await router.dropWaiting(first, queued(1, 42));
    await router.dropWaiting(first, queued(1, 42));
    expect(await router.claim(first, queued(1, 42))).toBeNull();
    online = true;
    await router.alarm();
    expect(run).not.toHaveBeenCalled();
    expect([...state.data.keys()].filter((key) => /^(wait|route):/.test(key))).toEqual([]);
    expect(await router.route(job(2))).toMatchObject({ step: "machine", skipped: [] });
  });

  test("a waiting job sent to a machine that just went offline stays in line", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    online = false;
    await router.requeue(routeId);
    // The machine looks online again, but its socket is gone by the time the job is sent.
    online = true;
    run.mockResolvedValueOnce("offline");
    await router.alarm();
    expect(state.data.get(`wait:${routeId}`)).toMatchObject({ jobId: 42 });
    await router.alarm();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].route).toMatchObject({ id: routeId, jobId: 42 });
  });

  test("a route that's unclaimed, done or unknown is left alone", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    // No job has claimed it yet, so there's nothing to put back.
    await router.requeue(routeId);
    expect(state.data.has(`route:${routeId}`)).toBe(true);
    await router.claim(routeId, queued(1, 42));
    await router.release(routeId);
    await router.requeue(routeId);
    await router.requeue("ffffffffffff");
    expect([...state.data.keys()].some((key) => key.startsWith("wait:"))).toBe(false);
    expect(dropHold).not.toHaveBeenCalled();
  });

  test("a job sent but never started goes back in line and out again", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    // The machine said its runner failed. Another machine's report changes nothing.
    await router.requeueSent(routeId, 42, "m2");
    expect(run).not.toHaveBeenCalled();
    await router.requeueSent(routeId, 42, "m1");
    expect(dropHold).toHaveBeenCalledWith(routeId);
    // The machine it failed on goes last, but it's the only one.
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: routeId, jobId: 42, requeues: 1 });
  });

  test("a job whose runner keeps failing ends after three tries", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    for (let i = 0; i < 3; i++) await router.requeueSent(routeId, 42, "m1");
    expect(run).toHaveBeenCalledTimes(2);
    expect(endJob).toHaveBeenCalledWith({
      routeId,
      jobId: 42,
      installationId: 7,
      repo: "leonel/cabal",
      reason: "runner_failed",
      machineId: "m1",
    });
    // Only the kept answer (asked:) is left.
    expect([`route:${routeId}`, `wait:${routeId}`].filter((key) => state.data.has(key))).toEqual(
      [],
    );
  });

  test("losing machines because they were removed doesn't end a job", async () => {
    const routeId = (await router.route(job(1))).runner!.slice(3);
    await router.claim(routeId, queued(1, 42));
    for (let i = 0; i < 4; i++) await router.requeueSent(routeId, 42, "m1", { removed: true });
    expect(run).toHaveBeenCalledTimes(4);
    expect(endJob).not.toHaveBeenCalled();
  });

  test("a job with no machine online ends after 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const routeId = (await router.route(job(1))).runner!.slice(3);
      await router.claim(routeId, queued(1, 42));
      online = false;
      await router.requeue(routeId);
      await router.alarm();
      vi.advanceTimersByTime(4 * 60_000);
      await router.alarm();
      expect(endJob).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      await router.alarm();
      expect(endJob).toHaveBeenCalledWith(
        expect.objectContaining({ routeId, reason: "no_machine" }),
      );
      expect(state.data.has(`wait:${routeId}`)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // A run whose first attempt had two relays, each routing its own job to its own label.
  // `startedBy`: who started the run. `recorded`: whether the re-run attempt's workflow_run (who
  // re-ran it) has come yet; the run's starter re-ran it.
  async function twoPicks(secondMachine = "self-hosted", recorded = true, startedBy = owner) {
    const now = Date.now();
    const decision = (pickJobId: string, runner: string, machine: string) =>
      `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, started_by_id, started_by_login, triggered_by_id, triggered_by_login, created_at) values ('w1', 1, 5, 1, '${pickJobId}', 'machine', '${runner}', '[]', '[]', '["${machine}"]', '[]', '{}', ?2, ?3, ?2, ?3, ?1)`;
    await env.DB.prepare(
      "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (1, 7, 'leonel/cabal', true, ?1, ?1, ?1)",
    )
      .bind(now)
      .run();
    for (const sql of [
      decision("relay-a", "rr-aaaaaaaaaaaa", "self-hosted"),
      decision("relay-b", "rr-bbbbbbbbbbbb", secondMachine),
    ])
      await env.DB.prepare(sql).bind(now, startedBy.id, startedBy.login).run();
    if (recorded) await rerunBy(startedBy, startedBy);
  }
  // The re-run attempt's workflow_run: `startedBy` started the run, `by` re-ran it.
  async function rerunBy(by: { id: number; login: string }, startedBy = owner) {
    await env.DB.prepare(
      "insert into workflow_run (id, run_attempt, installation_id, repository_id, repository_full_name, event, started_by_id, started_by_login, triggered_by_id, triggered_by_login, head_sha, status, github_updated_at, created_at, updated_at) values (5, 2, 7, 1, 'leonel/cabal', 'push', ?4, ?5, ?2, ?3, 'abc', 'in_progress', ?1, ?1, ?1)",
    )
      .bind(Date.now(), by.id, by.login, startedBy.id, startedBy.login)
      .run();
  }
  const teammate = { id: 600, login: "sofia" };
  const rerun = {
    ...queued(5, 77),
    runAttempt: 2,
    workspaceId: "w1",
    installationId: 7,
    repo: "leonel/cabal",
  };
  const routedAgain = {
    id: "bbbbbbbbbbbb",
    machineId: "m1",
    jobId: 77,
    runAttempt: 2,
    state: "dispatched",
  };

  test.each([
    ["the repository becomes public", "update github_repository set private = false where id = 1"],
    ["a different repository takes its name", "update github_repository set id = 2 where id = 1"],
  ])("a re-run cannot reuse a private machine route after %s", async (_, change) => {
    await twoPicks();
    await env.DB.prepare(change).run();
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBeNull();
    expect(state.data.has("route:bbbbbbbbbbbb")).toBe(false);
    expect(state.data.has("wait:bbbbbbbbbbbb")).toBe(false);
  });

  test("a re-run of the job the second relay routed goes to a machine again", async () => {
    await twoPicks();
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toMatchObject({
      id: "bbbbbbbbbbbb",
      machineId: "m1",
      jobId: 77,
      runAttempt: 2,
      state: "dispatched",
    });
  });

  test("a re-run whose machine is offline waits for it, then ends after 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await twoPicks();
      online = false;
      expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBe("waiting");
      expect(state.data.get("wait:bbbbbbbbbbbb")).toMatchObject({ jobId: 77, runAttempt: 2 });
      await router.alarm();
      vi.advanceTimersByTime(5 * 60_000);
      await router.alarm();
      expect(endJob).toHaveBeenCalledWith(
        expect.objectContaining({ routeId: "bbbbbbbbbbbb", jobId: 77, reason: "no_machine" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("a re-run whose machine is back in time takes it", async () => {
    await twoPicks();
    online = false;
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBe("waiting");
    online = true;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: "bbbbbbbbbbbb", jobId: 77 });
    expect(endJob).not.toHaveBeenCalled();
  });

  test("a teammate's re-run of the owner's run goes to the owner's only_me machine", async () => {
    // Before this attempt's workflow_run says who re-ran it: the run's starter is enough.
    await twoPicks("self-hosted", false);
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toMatchObject(routedAgain);
    expect(state.data.has("wait:bbbbbbbbbbbb")).toBe(false);
  });

  test("so does one whose workflow_run already says the teammate re-ran it", async () => {
    await twoPicks("self-hosted", false);
    await rerunBy(teammate);
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toMatchObject(routedAgain);
  });

  test("a teammate's re-run that waited for the owner's offline machine takes it once it's back", async () => {
    await twoPicks("self-hosted", false);
    online = false;
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBe("waiting");
    online = true;
    await router.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].route).toMatchObject({ id: "bbbbbbbbbbbb", jobId: 77 });
    expect(state.data.has("wait:bbbbbbbbbbbb")).toBe(false);
    expect(endJob).not.toHaveBeenCalled();
  });

  test("a re-run of a run a teammate started is refused by an only_me machine", async () => {
    // Even when the machine's owner re-ran it, before or after its workflow_run comes.
    await twoPicks("self-hosted", false, teammate);
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBeNull();
    await rerunBy(owner, teammate);
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBeNull();
    expect(state.data.has("wait:bbbbbbbbbbbb")).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  test("a re-run no machine's labels fit is refused before its workflow_run comes too", async () => {
    await twoPicks("gpu", false);
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBeNull();
    expect(state.data.has("wait:bbbbbbbbbbbb")).toBe(false);
  });

  test("Re-run all jobs: a teammate's pick at attempt 2 of the owner's run gets the only_me machine", async () => {
    const decision = await router.route({ ...job(9), triggeredBy: teammate, runAttempt: 2 });
    expect(decision.runner).toMatch(/^rr-/);
  });

  test("a teammate's first attempt of the owner's run still isn't the owner's", async () => {
    for (const runAttempt of [undefined, 1]) {
      const decision = await router.route({ ...job(9), triggeredBy: teammate, runAttempt });
      expect(decision.runner).toBeNull();
      expect(decision.skipped).toContainEqual(
        expect.objectContaining({ key: "machine", reason: "machine_not_shared" }),
      );
    }
  });

  test("a re-run no machine's labels fit, or on a label no pick of the run answered, is refused", async () => {
    await twoPicks("gpu");
    expect(await router.reroute("bbbbbbbbbbbb", rerun)).toBeNull();
    expect(await router.reroute("cccccccccccc", rerun)).toBeNull();
    expect([...state.data.keys()].some((key) => key.startsWith("wait:"))).toBe(false);
  });

  test("a machine back in time takes the job", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const routeId = (await router.route(job(1))).runner!.slice(3);
      await router.claim(routeId, queued(1, 42));
      online = false;
      await router.requeue(routeId);
      await router.alarm();
      vi.advanceTimersByTime(4 * 60_000);
      online = true;
      await router.alarm();
      expect(run).toHaveBeenCalledOnce();
      expect(endJob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Router: hosted providers that can't see the repo", () => {
  let router: InstanceType<typeof Router>;
  const groundboxJob = {
    ...job(1),
    ...relayInputs({ groundbox: ["groundbox-2vcpu"], github: ["ubuntu-latest"] }),
  };

  let env: Awaited<ReturnType<typeof createTestEnv>>;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    env = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      `insert into workspace (id, installation_id, name, slug, runner_order, created_at) values ('w1', 7, 'W', 'w', '{"steps":[{"key":"groundbox"},{"key":"github"}]}', ?1)`,
    ])
      await env.DB.prepare(sql).bind(now).run();
    github.orgAppSlugs.mockReset().mockResolvedValue(["groundbox-dev"]);
    router = new Router(memoryState().ctx as never, env as unknown as Env);
  });

  test("counts jobs' long waits by provider", async () => {
    await router.jobWaited("groundbox");
    await router.jobWaited("github");
    await router.jobWaited("groundbox");
    expect(await router.longWaits()).toEqual([
      { key: "github", jobs: 1 },
      { key: "groundbox", jobs: 2 },
    ]);
  });

  test("a provider whose App isn't installed on the org is skipped", async () => {
    github.orgAppSlugs.mockResolvedValue(["blacksmith-sh"]);
    const decision = await router.route(groundboxJob);
    expect(decision).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [
        { key: "groundbox", reason: "provider_no_access", access: { cause: "not_installed" } },
      ],
    });
  });

  test("a Boat job is skipped on the org without Boat's App", async () => {
    await env.DB.prepare(
      `update workspace set runner_order = '{"steps":[{"key":"boat"},{"key":"github"}]}' where id = 'w1'`,
    ).run();
    const boatJob = {
      ...job(1),
      ...relayInputs({ boat: ["boat-small"], github: ["ubuntu-latest"] }),
    };
    expect(await router.route(boatJob)).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "boat", reason: "provider_no_access", access: { cause: "not_installed" } }],
    });
  });

  test("a provider that ran the repo's jobs lately isn't skipped for a missing App until it misses one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.orgAppSlugs.mockResolvedValue([]);
    await router.providerPicked("groundbox", 1, Date.now());
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
    await router.providerMissed("groundbox", 1, true, Date.now());
    expect(await router.route(groundboxJob)).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "groundbox", access: { cause: "not_installed" } }],
    });
  });

  test("GitHub not saying which Apps are installed never skips one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.orgAppSlugs.mockRejectedValue(new Error("GET /orgs/acme/installations failed with 403"));
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
  });

  test("a repo with its own order walks it; the rest walk the workspace's", async () => {
    await env.DB.prepare(
      `insert into repo_runner_order (workspace_id, repository_id, repository, runner_order, updated_at) values ('w1', 2, 'acme/two', '{"steps":[{"key":"github"}]}', ?1)`,
    )
      .bind(Date.now())
      .run();
    const workspaceOrder = await router.route(groundboxJob);
    expect(workspaceOrder.runner).toBe("groundbox-2vcpu");
    expect(workspaceOrder.ownOrder).toBeUndefined();
    expect(await router.route({ ...groundboxJob, repositoryId: 2 })).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [],
      ownOrder: true,
    });
  });

  test("a repo linked to a router config walks it, unless its relay names another", async () => {
    const now = Date.now();
    const config = `insert into router_config (workspace_id, name, runner_order, updated_at) values ('w1', ?1, ?2, ?3)`;
    await env.DB.batch([
      env.DB.prepare(config).bind("two", '{"steps":[{"key":"github"}]}', now),
      env.DB.prepare(config).bind("free", '{"steps":[{"key":"groundbox"}]}', now),
      env.DB.prepare(
        `insert into repo_router (workspace_id, repository_id, repository, router) values ('w1', 2, 'acme/two', 'two')`,
      ),
    ]);
    const linked = await router.route({ ...groundboxJob, repositoryId: 2 });
    expect(linked).toMatchObject({ runner: "ubuntu-latest", router: "two" });
    // Its relay named no router.
    expect(linked.ownOrder).toBe(true);
    expect(await router.route({ ...groundboxJob, repositoryId: 2, router: "free" })).toMatchObject({
      runner: "groundbox-2vcpu",
      router: "free",
    });
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");

    // Another default takes the jobs whose relay names no router, apart from the linked repo's.
    await env.DB.prepare(
      `insert into workspace_router (workspace_id, default_router) values ('w1', 'two')`,
    ).run();
    expect(await router.route(groundboxJob)).toMatchObject({
      runner: "ubuntu-latest",
      router: "two",
      ownOrder: true,
    });
    const first = await router.route({ ...groundboxJob, router: FIRST_ROUTER_NAME });
    expect(first).toMatchObject({ runner: "groundbox-2vcpu", router: FIRST_ROUTER_NAME });
    expect(first.ownOrder).toBeUndefined();
  });

  test("a relay that names an order walks it over the repo's own, and fails on a name not kept", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `insert into repo_runner_order (workspace_id, repository_id, repository, runner_order, updated_at) values ('w1', 2, 'acme/two', '{"steps":[{"key":"groundbox"}]}', ?1)`,
    )
      .bind(now)
      .run();
    await env.DB.prepare(
      `insert into router_config (workspace_id, name, runner_order, updated_at) values ('w1', 'lite', '{"steps":[{"key":"github"}]}', ?1)`,
    )
      .bind(now)
      .run();
    expect(await router.route({ ...groundboxJob, repositoryId: 2, router: "lite" })).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [],
      router: "lite",
    });
    const missing = await router.route({ ...groundboxJob, router: "free" });
    expect(missing).toMatchObject({ runner: null, skipped: [], router: "free" });
    expect(missing.runner === null && missing.reason).toContain("no router config named `free`");
  });

  test("a provider refusing jobs at its spend limit is skipped until a trial goes through", async () => {
    await env.DB.prepare(
      `update workspace set runner_order = '{"steps":[{"key":"blacksmith"},{"key":"github"}]}' where id = 'w1'`,
    ).run();
    github.orgAppSlugs.mockResolvedValue(["blacksmith-sh"]);
    const blacksmithJob = {
      ...job(1),
      ...relayInputs({ blacksmith: ["blacksmith-2vcpu-ubuntu-2404"], github: ["ubuntu-latest"] }),
    };
    expect((await router.route(blacksmithJob)).runner).toBe("blacksmith-2vcpu-ubuntu-2404");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await router.providerSpendLimited("blacksmith", Date.now());
    expect(await router.route(blacksmithJob)).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "blacksmith", reason: "provider_spend_limit" }],
    });
    // After the first wait, one job goes as the trial; the rest skip while it's out.
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000 });
    try {
      expect((await router.route(blacksmithJob)).runner).toBe("blacksmith-2vcpu-ubuntu-2404");
      expect((await router.route(blacksmithJob)).runner).toBe("ubuntu-latest");
      // Not refused again within its window: the provider takes jobs again.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect((await router.route(blacksmithJob)).runner).toBe("blacksmith-2vcpu-ubuntu-2404");
      expect((await router.route(blacksmithJob)).runner).toBe("blacksmith-2vcpu-ubuntu-2404");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a miss skips the provider for that repo until a runner picks one of its jobs up", async () => {
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
    await router.providerMissed("groundbox", 1, false, Date.now());
    const skipped = await router.route(groundboxJob);
    expect(skipped).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "groundbox", reason: "provider_no_access", access: { cause: "missed" } }],
    });
    // Another repo still goes there.
    expect((await router.route({ ...groundboxJob, repositoryId: 2 })).runner).toBe(
      "groundbox-2vcpu",
    );
    await router.providerPicked("groundbox", 1, Date.now() - 60_000);
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
  });

  test("a slow start keeps skipping the repo while older jobs start, and keeps it seen", async () => {
    await router.providerPicked("groundbox", 1, Date.now() - 60_000);
    await router.providerMissed("groundbox", 1, true, Date.now());
    expect(await router.providerSeen("groundbox", 1)).toBe(true);
    // A job that queued before the miss starting there doesn't end it: it was in the backlog.
    await router.providerPicked("groundbox", 1, Date.now() - 60_000);
    expect(await router.route(groundboxJob)).toMatchObject({
      runner: "ubuntu-latest",
      skipped: [{ key: "groundbox", reason: "provider_no_access", access: { cause: "slow" } }],
    });
    // One that queued since does.
    await router.providerPicked("groundbox", 1, Date.now());
    expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
  });

  test("a provider is still missing the repo until it runs one of its jobs", async () => {
    const later = () => Date.now() + 1_000;
    expect(await router.providerStillMissing("groundbox", 1, later())).toBe(false);
    await router.providerPicked("groundbox", 1, Date.now() - 60_000);
    await router.providerMissed("groundbox", 1, true, Date.now());
    expect(await router.providerStillMissing("groundbox", 1, later())).toBe(true);
    expect(await router.providerStillMissing("groundbox", 1, Date.now() - 60_000)).toBe(false);
    expect(await router.providerStillMissing("groundbox", 2, later())).toBe(false);
    await router.providerPicked("groundbox", 1, later());
    expect(await router.providerStillMissing("groundbox", 1, later())).toBe(false);
  });

  describe("once the provider's trial for the repo is due", () => {
    // Misses a job, then waits out the first backoff.
    const miss = async () => {
      await router.providerMissed("groundbox", 1, false, Date.now());
      vi.setSystemTime(Date.now() + 11 * 60_000);
    };
    beforeEach(() => {
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    test("a step past its limit leaves it for a later step", async () => {
      const steps = [{ key: "groundbox", spendLimit: { usd: 1 } }, { key: "groundbox" }];
      await env.DB.prepare("update workspace set runner_order = ?1")
        .bind(JSON.stringify({ steps: [...steps, { key: "github" }] }))
        .run();
      Object.assign(router, { spend: { get: async () => ({ account: "acme", spentUsd: 5 }) } });
      await miss();
      expect(await router.route(groundboxJob)).toMatchObject({
        runner: "groundbox-2vcpu",
        skipped: [{ key: "groundbox", reason: "spend_limit" }],
      });
    });

    test("a runner type that isn't starting jobs doesn't use it up", async () => {
      await miss();
      const now = Date.now();
      await router.updateHealth(
        [3, 2, 1].map((minutesAgo) => ({
          key: "groundbox" as const,
          label: "groundbox-2vcpu",
          queuedAt: now - minutesAgo * 60_000,
          startedAt: null,
          failedAt: now - minutesAgo * 60_000 + 5_000,
          missed: true,
        })),
        now,
      );
      expect(await router.route(groundboxJob)).toMatchObject({
        skipped: [{ key: "groundbox", reason: "provider_unhealthy" }],
      });
      await router.clearHealth("groundbox", "groundbox-2vcpu");
      expect((await router.route(groundboxJob)).runner).toBe("groundbox-2vcpu");
    });

    test("only one of two picks at once gets it", async () => {
      // One at a time, as a Durable Object runs them.
      let last: Promise<unknown> = Promise.resolve();
      const blockConcurrencyWhile = <T>(fn: () => Promise<T>) => {
        const next = last.then(fn);
        last = next;
        return next;
      };
      const ctx = { ...memoryState().ctx, blockConcurrencyWhile };
      router = new Router(ctx as never, env as unknown as Env);
      await miss();
      const picks = await Promise.all([router.route(groundboxJob), router.route(groundboxJob)]);
      expect(picks.map((pick) => pick.runner).toSorted()).toEqual([
        "groundbox-2vcpu",
        "ubuntu-latest",
      ]);
    });
  });

  describe("a re-run whose job got stuck on the only provider that can take it", () => {
    const retry = {
      kind: "provider_missed" as const,
      runner: "other" as const,
      failedStep: "groundbox",
      failedMachineId: null,
      triggeredBy: null,
    };
    const rerun = { ...groundboxJob, github: [], runAttempt: 2, retry };
    const missedRouter = async () => {
      const router = new Router(memoryState().ctx as never, env);
      await router.providerMissed("groundbox", 1, true, Date.now());
      return router;
    };

    test("fails with the reason instead of going back there", async () => {
      const router = await missedRouter();
      expect(await router.route(rerun)).toMatchObject({
        runner: null,
        reason: expect.stringContaining("Groundbox didn't start this repo's last job"),
      });
    });

    test("goes back when a person re-ran it, or it got stuck somewhere else", async () => {
      const router = await missedRouter();
      expect((await router.route({ ...rerun, retry: null })).runner).toBe("groundbox-2vcpu");
      const elsewhere = { ...retry, failedStep: "blacksmith" };
      expect((await router.route({ ...rerun, retry: elsewhere })).runner).toBe("groundbox-2vcpu");
    });

    test("goes back while the provider runs the account's other jobs", async () => {
      const router = await missedRouter();
      vi.spyOn(router, "staysInLine").mockResolvedValue(true);
      expect((await router.route(rerun)).runner).toBe("groundbox-2vcpu");
    });
  });

  test("skipsProvider says whether a pick skips a provider's runner type for the repo", async () => {
    const label = "blacksmith-2vcpu-ubuntu-2404";
    expect(await router.skipsProvider("groundbox", "groundbox-2vcpu", 1)).toBe(false);
    await router.providerMissed("groundbox", 1, false, Date.now());
    expect(await router.skipsProvider("groundbox", "groundbox-2vcpu", 1)).toBe(true);
    expect(await router.skipsProvider("groundbox", "groundbox-2vcpu", 2)).toBe(false);
    const now = Date.now();
    const misses = [3, 2, 1].map((minutesAgo) => ({
      key: "blacksmith" as const,
      label,
      queuedAt: now - minutesAgo * 60_000,
      startedAt: null,
      failedAt: now - minutesAgo * 60_000 + 5_000,
      missed: true,
    }));
    await router.updateHealth(misses, now);
    expect(await router.skipsProvider("blacksmith", label, 1)).toBe(true);
    expect(await router.skipsProvider("blacksmith", "blacksmith-4vcpu-ubuntu-2404", 1)).toBe(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await router.providerSpendLimited("blacksmith", now);
    expect(await router.skipsProvider("blacksmith", "blacksmith-4vcpu-ubuntu-2404", 1)).toBe(true);
  });

  test("a provider that picked up a job of the repo is seen there until it misses again", async () => {
    expect(await router.providerSeen("groundbox", 1)).toBe(false);
    await router.providerPicked("groundbox", 1, Date.now());
    expect(await router.providerSeen("groundbox", 1)).toBe(true);
    expect(await router.providerSeen("groundbox", 2)).toBe(false);
    await router.providerMissed("groundbox", 1, false, Date.now());
    expect(await router.providerSeen("groundbox", 1)).toBe(false);
  });

  test("a provider running another job of the repo is seen there before a takeover says so", async () => {
    const run = (id: number, runner: string | null) =>
      env.DB.prepare(
        "insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, runner_name, created_at, updated_at, started_at) values (?1, 7, 1, 'acme/app', 9, 1, 'test', '[\"groundbox-2vcpu\"]', ?2, ?3, ?3, ?4)",
      )
        .bind(id, runner, Date.now(), runner && Date.now())
        .run();
    await run(1, null);
    expect(await router.providerSeen("groundbox", 1, 7)).toBe(false);
    await run(2, "gbx-2");
    const woken = new Router(memoryState().ctx as never, env);
    expect(await woken.providerSeen("groundbox", 2, 7)).toBe(false);
    expect(await woken.providerSeen("groundbox", 1, 7)).toBe(true);
    // Kept, so later checks don't read the jobs.
    expect(await woken.providerSeen("groundbox", 1)).toBe(true);
  });
});

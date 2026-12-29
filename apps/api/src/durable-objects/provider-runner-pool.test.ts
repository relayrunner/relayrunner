// The balance pool's jobs in ProviderRunner: one job, offered to several providers in turn. The rest
// of ProviderRunner is in provider-runner.test.ts.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { asc } from "drizzle-orm";
import { startAnswer } from "@relayrunner/provider-adapter/provider-api";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { estimateJobCost } from "../ingest/job-cost.ts";
import type { MachinePrice } from "@relayrunner/providers";
import { createTestEnv, MOCK_PRICE } from "../testing.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  deleteRunner: vi.fn(),
  runnerBusy: vi.fn(),
  jobRunner: vi.fn(),
  mint: vi.fn(),
}));
// Each provider's calls, by its id.
const start = vi.hoisted(() => vi.fn());
const cancel = vi.hoisted(() => vi.fn());
const usage = vi.hoisted(() => vi.fn());
const prices = vi.hoisted(() => ({}) as Record<string, string | null>);
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: github.deleteRunner,
  runnerBusy: github.runnerBusy,
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobRunner: github.jobRunner,
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: github.mint,
}));
vi.mock("../routing/balance-pool.ts", () => ({
  poolLimit: (provider: string) => ({ mock: 1, groundbox: 1, boat: 1 })[provider] ?? null,
}));
vi.mock("../providers/compute/adapters.ts", () => ({
  providerConnection: async (_env: unknown, _db: unknown, provider: string) => ({
    account: {},
    customer: `cus-${provider}`,
    adapter: {
      start: (_ctx: unknown, _account: unknown, lease: unknown) => start(provider, lease),
      cancel: (_ctx: unknown, _account: unknown, id: string) => cancel(provider, id),
      usage: () => usage(provider),
      status: async () => "running",
    },
  }),
}));
vi.mock("../providers/compute/provider-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/compute/provider-api.ts")>()),
  providerApiTerms: async () => null,
  providerLeasePrice: async (_db: unknown, provider: string) => {
    const priceUsd = prices[provider];
    if (!priceUsd) return { misfit: true };
    const { listedPriceId: _id, ...price } = MOCK_PRICE;
    return {
      price: {
        ...price,
        priceUsd,
        item: "machine",
        basis: "fixed",
        shape: { os: "linux", arch: "x64", cpus: 2, memoryGib: 8 },
        tier: null,
        from: null,
        entry: { key: price.key, price_usd: priceUsd },
      } satisfies MachinePrice,
    };
  },
}));

const { ProviderRunner, ONLINE_DEADLINE_MS } = await import("./provider-runner.ts");
const { ProviderPool } = await import("./provider-pool.ts");
const { holdMicros } = await import("../holds.ts");

const label = "relayrunner-balance-2cpu-a1b2c3d4e5f6";
const job = {
  provider: "balance",
  pool: ["groundbox", "mock"],
  label,
  cpus: 2,
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 9,
  repo: "acme/app",
  runId: 100,
  runAttempt: 1,
};
const queued = { jobId: 42, jobName: "build", workflow: "CI", installationId: 7, queuedAt: 1 };
const accepted = startAnswer(202, {});
const full = {
  ok: false,
  refusal: { code: "unavailable", detailCode: "no_capacity", retryAfterSeconds: 60 },
  message: "full",
};
const noAnswer = { ok: false, refusal: null, message: "timeout" };

describe("ProviderRunner for the balance pool", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let runner: InstanceType<typeof ProviderRunner>;
  let pool: InstanceType<typeof ProviderPool>;
  const takeover = vi.fn();
  const providerAnswered = vi.fn();
  const now = 1_000_000;

  beforeEach(async () => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    for (const method of ["log", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => {});
    let runnerId = 0;
    github.deleteRunner.mockReset().mockResolvedValue(undefined);
    github.runnerBusy.mockReset().mockResolvedValue(false);
    github.jobRunner.mockReset().mockResolvedValue({ status: "queued", runnerName: null });
    github.mint.mockReset().mockImplementation(async () => ({
      scope: { kind: "repo", repo: "acme/app" },
      jit: { runnerId: ++runnerId, encodedJitConfig: "jit" },
    }));
    start.mockReset().mockResolvedValue(accepted);
    cancel.mockReset().mockResolvedValue("cancelled");
    usage.mockReset().mockResolvedValue({
      status: "final",
      lines: [{ item: "machine", quantity: "90", unit: "machine_second" }],
    });
    for (const key of Object.keys(prices)) delete prices[key];
    Object.assign(prices, { mock: "0.0036", groundbox: "0.0072" });
    takeover.mockReset().mockResolvedValue(true);
    providerAnswered.mockReset().mockResolvedValue(undefined);
    const base = await createTestEnv();
    pool = new ProviderPool(memoryState().ctx as never, base);
    env = {
      ...base,
      PROVIDER_TAKEOVER: { getByName: () => ({ start: takeover }) },
      ROUTER: { getByName: () => ({ providerAnswered }) },
      PROVIDER_POOL: { getByName: () => pool },
    } as unknown as Env;
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: 7,
      accountId: 7007,
      accountLogin: "acme",
      accountType: "Organization",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.balanceCredit).values({
      id: "credit-w1",
      workspaceId: "w1",
      githubAccountId: 7007,
      amountMicros: 10_000_000,
      source: "stripe",
      idempotencyKey: "pi_w1",
      createdAt: new Date(),
    });
    state = memoryState();
    runner = new ProviderRunner(state.ctx as never, env);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const at = (ms: number) => vi.setSystemTime(ms);
  const rows = () =>
    createDb(env.DB)
      .select()
      .from(schema.runnerRequest)
      .orderBy(asc(schema.runnerRequest.githubRunnerId));
  const holds = () => createDb(env.DB).select().from(schema.balanceHold);
  const active = async () => (await holds()).filter((hold) => hold.state === "active");
  const asked = () => start.mock.calls.map(([provider]) => provider);
  const fill = (provider: string) =>
    pool.take({ provider, requestId: `other-${provider}`, workspaceId: "w2", limited: false });
  const isFree = async (provider: string) => (await pool.closed([provider])) === null;
  const go = async () => {
    expect(await runner.route(job)).toEqual({ ok: true });
    await runner.queued(queued);
  };

  test("holds the dearest provider's price and asks the cheapest first", async () => {
    expect(await runner.route(job)).toEqual({ ok: true });
    expect(await active()).toEqual([
      expect.objectContaining({
        provider: "balance",
        amountMicros: holdMicros({ priceUsd: "0.0072", unit: "machine_minute" }),
      }),
    ]);
    await runner.queued(queued);
    expect(asked()).toEqual(["mock"]);
    expect(await rows()).toEqual([
      expect.objectContaining({ provider: "mock", state: "accepted", customer: "cus-mock" }),
    ]);
    // The route's hold is the request's now, and names the provider.
    expect(await active()).toEqual([expect.objectContaining({ provider: "mock" })]);
    expect(await isFree("mock")).toBe(false);
    // The Router's own backoff is for the providers' own steps.
    expect(providerAnswered).not.toHaveBeenCalled();
  });

  test("leaves out a provider with no machine that fits", async () => {
    prices.mock = null;
    await go();
    expect(asked()).toEqual(["groundbox"]);
  });

  test("isn't routed when every provider is full, so the job goes to the next step", async () => {
    await fill("mock");
    await fill("groundbox");
    expect(await runner.route(job)).toEqual({
      ok: false,
      refused: { outcome: "full", code: "pool_full" },
    });
    expect(await holds()).toEqual([]);
  });

  test("a provider at our limit is passed over without being asked", async () => {
    await fill("mock");
    await go();
    expect(asked()).toEqual(["groundbox"]);
    expect(github.mint).toHaveBeenCalledTimes(1);
    expect(takeover).not.toHaveBeenCalled();
  });

  test("a refusal moves the queued job to the next provider on the same label", async () => {
    start.mockResolvedValueOnce(full);
    await go();
    expect(asked()).toEqual(["mock", "groundbox"]);
    expect(takeover).not.toHaveBeenCalled();
    expect(await rows()).toEqual([
      expect.objectContaining({ provider: "mock", state: "refused", label }),
      expect.objectContaining({ provider: "groundbox", state: "accepted", label }),
    ]);
    // The refused provider's runner is gone from GitHub, and only one hold is left.
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", expect.anything(), 1);
    expect(github.mint.mock.calls.map((call) => call[2].name)).toEqual([label, `${label}-2`]);
    expect(await active()).toEqual([expect.objectContaining({ provider: "groundbox" })]);
    // The refusal is cancelled with the provider that gave it, and the wait it named is kept.
    await runner.alarm();
    expect(cancel.mock.calls.map(([provider]) => provider)).toEqual(["mock"]);
    expect(await pool.closed(["mock"])).toEqual({ outcome: "full", code: "no_capacity" });
    at(now + 60_000);
    expect(await isFree("mock")).toBe(true);
  });

  test("the job is handed over once, when every provider refused it", async () => {
    start.mockResolvedValue(full);
    await go();
    expect(asked()).toEqual(["mock", "groundbox"]);
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(takeover).toHaveBeenCalledWith(expect.objectContaining({ key: "balance", jobId: 42 }));
    expect(await active()).toEqual([]);
    // A redelivered `queued`, and later alarms, start nothing.
    await runner.queued(queued);
    at(now + 10 * 60_000);
    await runner.alarm();
    expect(start).toHaveBeenCalledTimes(2);
    expect(takeover).toHaveBeenCalledTimes(1);
  });

  test("a runner that never comes online moves the job to the next provider", async () => {
    await go();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(asked()).toEqual(["mock", "groundbox"]);
    expect(takeover).not.toHaveBeenCalled();
    // The second one doesn't either: now the job goes to the next step.
    at(now + 2 * ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(asked()).toEqual(["mock", "groundbox"]);
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(await active()).toEqual([]);
    expect(await isFree("mock")).toBe(true);
  });

  test("a job GitHub says isn't queued any more isn't offered again", async () => {
    await go();
    github.jobRunner.mockResolvedValue({ status: "completed", runnerName: null });
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(asked()).toEqual(["mock"]);
    expect(takeover).not.toHaveBeenCalled();
  });

  test("a job cancelled while a provider refuses it isn't offered to the next", async () => {
    start.mockImplementationOnce(async () => {
      await runner.completed(42, "cancelled", null);
      return full;
    });
    await go();
    expect(asked()).toEqual(["mock"]);
    expect(takeover).not.toHaveBeenCalled();
    expect(await active()).toEqual([]);
  });

  test("a job cancelled while its next runner is minted starts nothing", async () => {
    start.mockResolvedValueOnce(full);
    const mint = github.mint.getMockImplementation()!;
    github.mint.mockImplementationOnce(mint).mockImplementationOnce(async (...args) => {
      await runner.completed(42, "cancelled", null);
      return mint(...args);
    });
    await go();
    expect(asked()).toEqual(["mock"]);
    expect(github.deleteRunner).toHaveBeenCalledTimes(2);
    expect(takeover).not.toHaveBeenCalled();
    expect(await active()).toEqual([]);
    expect(await isFree("groundbox")).toBe(true);
  });

  test("goes on with the next provider after the object restarted mid-start", async () => {
    let hang!: () => void;
    start.mockImplementationOnce(() => new Promise((resolve) => (hang = () => resolve(noAnswer))));
    await runner.route(job);
    const lost = runner.queued(queued);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    runner = new ProviderRunner(state.ctx as never, env);
    // Waiting moved the clock on a little.
    at(now + 40_000);
    await runner.alarm();
    expect(start).toHaveBeenCalledTimes(1);
    at(now + 70_000);
    await runner.alarm();
    expect(asked()).toEqual(["mock", "groundbox"]);
    expect(takeover).not.toHaveBeenCalled();
    hang();
    await lost;
  });

  test("the provider that ran the job is the one charged, and its slot is freed", async () => {
    start.mockResolvedValueOnce(full);
    await go();
    const name = `${label}-2`;
    await runner.inProgress(42, name);
    at(now + 60_000);
    const times = { startedAt: now + 1_000, completedAt: now + 60_000 };
    await runner.completed(42, "success", name, times);
    expect(await isFree("groundbox")).toBe(true);
    // Before the receipt lands, the job's estimate already names the provider.
    const cost = () =>
      estimateJobCost(
        createDb(env.DB),
        {} as never,
        {
          id: 42,
          labels: [label],
          runnerName: name,
          runnerGroupName: null,
          startedAt: new Date(times.startedAt),
          completedAt: new Date(times.completedAt),
        } as never,
      );
    expect(await cost()).toMatchObject({ provider: "groundbox" });
    at(now + 90_000);
    await runner.alarm();
    const db = createDb(env.DB);
    expect(await db.select().from(schema.receipt)).toEqual([
      expect.objectContaining({ provider: "groundbox", jobId: 42 }),
    ]);
    expect(await cost()).toMatchObject({ provider: "groundbox" });
    expect(await active()).toEqual([]);
  });

  test("a lease on a provider's own step counts toward the pool's limit there", async () => {
    const own = "relayrunner-mock-2cpu-a1b2c3d4e5f6";
    await runner.route({ ...job, provider: "mock", pool: undefined, label: own });
    await fill("mock");
    await runner.queued(queued);
    expect(asked()).toEqual(["mock"]);
    await pool.free("other-mock");
    expect(await isFree("mock")).toBe(false);
    expect(providerAnswered).toHaveBeenCalledWith("mock", null, null);
  });
});

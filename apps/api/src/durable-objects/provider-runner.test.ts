import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { startAnswer } from "@relayrunner/provider-adapter/provider-api";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { GitHubError } from "../github/github-api.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import { COST_BASIS, USAGE_TYPE } from "../ingest/job-cost.ts";
import type { LeasePrice, MachinePrice } from "@relayrunner/providers";
import { createTestEnv, MOCK_PRICE } from "../testing.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  token: vi.fn(async () => "ghs_test"),
  deleteRunner: vi.fn(async () => undefined),
  runnerBusy: vi.fn(async (): Promise<boolean | null> => false),
  mint: vi.fn(),
  job: vi.fn(),
}));
const api = vi.hoisted(() => ({
  account: vi.fn(),
  startRunner: vi.fn(),
  cancelRunner: vi.fn(),
  runnerUsage: vi.fn(),
  runnerStatus: vi.fn(),
  providerApiTerms: vi.fn(),
  providerLeasePrice: vi.fn(),
  releaseRunner: vi.fn(),
}));
// On: the adapter has release(), as one whose machine outlives its runner does.
const releasing = vi.hoisted(() => ({ on: false }));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: github.token,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: github.deleteRunner,
  runnerBusy: github.runnerBusy,
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobRunner: github.job,
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: github.mint,
}));
const receipts = vi.hoisted(() => ({ fail: 0 }));
vi.mock("../receipts.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../receipts.ts")>();
  return {
    ...actual,
    // Fails the next `receipts.fail` inserts when D1 runs them (a NOT NULL violation), so the
    // statements batched beside it roll back, as they would in a D1 outage.
    insertReceipt: (...[db, row]: Parameters<typeof actual.insertReceipt>) => {
      if (receipts.fail > 0) {
        receipts.fail--;
        return actual.insertReceipt(db, { ...row, workspaceId: null as never });
      }
      return actual.insertReceipt(db, row);
    },
  };
});
const purchases = vi.hoisted(() => ({ fail: 0 }));
vi.mock("../purchases.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../purchases.ts")>();
  return {
    ...actual,
    // Fails the next `purchases.fail` inserts when D1 runs them, like insertReceipt above.
    insertPurchase: (...[db, row]: Parameters<typeof actual.insertPurchase>) => {
      if (purchases.fail > 0) {
        purchases.fail--;
        return actual.insertPurchase(db, {
          ...row,
          workspaceId: null as never,
        });
      }
      return actual.insertPurchase(db, row);
    },
  };
});
// `of`: the provider the limits are for, when not all of them.
const room = vi.hoisted(() => ({
  limits: undefined as { vcpus: number } | undefined,
  of: undefined as string | undefined,
}));
vi.mock("../providers/compute/adapters.ts", () => ({
  adapterOf: (id: string) => (room.of && room.of !== id ? {} : room),
  // The provider's adapter, reduced to the api spies: each gets (account, lease or lease id, ...).
  providerConnection: async (_env: unknown, _db: unknown, provider: string) => {
    const account = await api.account(provider);
    return (
      account && {
        account,
        customer: account.customer,
        adapter: {
          start: (_ctx: unknown, a: unknown, lease: unknown) => api.startRunner(a, lease),
          // The provider's ref for the machine is passed on last, only when the start named one.
          status: (_ctx: unknown, a: unknown, id: string, ...ref: unknown[]) =>
            api.runnerStatus(a, id, ...ref.filter((r) => r !== undefined)),
          cancel: (_ctx: unknown, a: unknown, id: string, reason: string, ...ref: unknown[]) =>
            api.cancelRunner(a, id, reason, ...ref.filter((r) => r !== undefined)),
          usage: (_ctx: unknown, a: unknown, id: string, ...ref: unknown[]) =>
            api.runnerUsage(a, id, ...ref.filter((r) => r !== undefined)),
          ...(releasing.on && {
            release: (_ctx: unknown, a: unknown, id: string, ...ref: unknown[]) =>
              api.releaseRunner(a, id, ...ref.filter((r) => r !== undefined)),
          }),
        },
      }
    );
  },
}));
vi.mock("../providers/compute/provider-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/compute/provider-api.ts")>()),
  providerApiTerms: api.providerApiTerms,
  providerLeasePrice: api.providerLeasePrice,
}));

const { ProviderRunner, ONLINE_DEADLINE_MS, cancelRetryMs } = await import("./provider-runner.ts");
const { holdMicros } = await import("../holds.ts");
const { forgetCatalog } = await import("../providers/catalog/provider-catalog.ts");

const label = "relayrunner-mock-2cpu-a1b2c3d4e5f6";
const scope = { kind: "repo" as const, repo: "acme/app" };
const job = {
  provider: "mock" as const,
  label,
  cpus: 2,
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 9,
  repo: "acme/app",
  runId: 100,
  runAttempt: 1,
};
const queued = {
  jobId: 42,
  jobName: "build",
  workflow: "CI",
  installationId: 7,
  queuedAt: 1,
};
const key = "mock-2vcpu-linux";
// Any stored listed price, as a receipt or purchase names it.
const listedPriceId = expect.stringMatching(/^lpr_[0-9a-f]{64}$/);
// A listed price as the pick reads it from the price file, for a price.
const listed = ({ listedPriceId: _id, ...price }: LeasePrice): MachinePrice => ({
  ...price,
  item: "machine",
  basis: "fixed",
  shape: { os: "linux", arch: "x64", cpus: 2, memoryGib: 8 },
  tier: null,
  from: null,
  entry: { key: price.key, price_usd: price.priceUsd },
});
const usage = (status: "final" | "accruing", seconds: number, item = "machine") => ({
  status,
  lines: [{ item, quantity: String(seconds), unit: "machine_second" }],
});
const finalUsage = usage("final", 90);
const accepted = startAnswer(202, {});
const noAnswer = { ok: false, refusal: null, message: "timeout" };

describe("ProviderRunner", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let runner: InstanceType<typeof ProviderRunner>;
  const takeover = vi.fn();
  const providerAnswered = vi.fn();
  const providerBackingOff = vi.fn();
  const now = 1_000_000;

  beforeEach(async () => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fn of [...Object.values(github), ...Object.values(api)]) fn.mockReset();
    github.token.mockResolvedValue("ghs_test");
    github.runnerBusy.mockResolvedValue(false);
    github.mint.mockResolvedValue({
      scope,
      jit: { runnerId: 6, encodedJitConfig: "jit2" },
    });
    github.job.mockResolvedValue({ status: "queued", runnerName: null, runnerId: null });
    api.account.mockImplementation(async (provider: string) => ({
      provider,
      baseUrl: "https://m",
      key: "k",
      customer: "c",
    }));
    api.startRunner.mockResolvedValue(accepted);
    api.cancelRunner.mockResolvedValue("cancelled");
    api.runnerUsage.mockResolvedValue(finalUsage);
    api.providerApiTerms.mockResolvedValue(null);
    api.providerLeasePrice.mockResolvedValue({ price: listed(MOCK_PRICE) });
    receipts.fail = 0;
    purchases.fail = 0;
    releasing.on = false;
    room.limits = undefined;
    room.of = undefined;
    api.releaseRunner.mockResolvedValue(true);
    api.runnerStatus.mockResolvedValue("running");
    takeover.mockReset().mockResolvedValue(true);
    providerAnswered.mockReset().mockResolvedValue(undefined);
    providerBackingOff.mockReset().mockResolvedValue(false);
    env = {
      ...(await createTestEnv()),
      PROVIDER_TAKEOVER: { getByName: () => ({ start: takeover }) },
      ROUTER: { getByName: () => ({ providerAnswered, providerBackingOff }) },
    } as unknown as Env;
    await createDb(env.DB).insert(schema.githubInstallation).values({
      id: 7,
      accountId: 7007,
      accountLogin: "acme",
      accountType: "Organization",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // Enough for a few holds, so starts aren't refused for the balance.
    await createDb(env.DB).insert(schema.balanceCredit).values({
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

  const rows = () =>
    createDb(env.DB)
      .select()
      .from(schema.runnerRequest)
      .where(eq(schema.runnerRequest.label, label))
      .orderBy(asc(schema.runnerRequest.githubRunnerId));
  const row = async (i = 0) => (await rows())[i];
  const at = (ms: number) => vi.setSystemTime(ms);
  const receipts_ = () => createDb(env.DB).select().from(schema.receipt);
  const purchases_ = () => createDb(env.DB).select().from(schema.purchase);
  const holds_ = () => createDb(env.DB).select().from(schema.balanceHold);
  // The pick routes the label, then GitHub queues job 42 on it, which starts its runner.
  const start = async () => {
    await runner.route(job);
    await runner.queued(queued);
  };
  // Starts a runner that takes job 42 and finishes it at `end`, then reads its final usage.
  const runToUsage = async (end = now + 60_000, conclusion = "success") => {
    await start();
    await runner.inProgress(42, label);
    at(end);
    await runner.completed(42, conclusion, label, {
      startedAt: now + 1_000,
      completedAt: end,
    });
    at(end + 30_000);
    await runner.alarm();
  };

  test("ends the machine once its job finished, when the adapter has release()", async () => {
    releasing.on = true;
    api.releaseRunner.mockResolvedValueOnce(false);
    await start();
    await runner.inProgress(42, label);
    at(now + 60_000);
    await runner.completed(42, "success", label);
    await runner.alarm();
    const { requestId } = (await row())!;
    // Not confirmed: tried again with the cancel's backoff.
    expect(api.releaseRunner).toHaveBeenCalledWith(expect.anything(), requestId);
    expect(state.alarm()).toBe(now + 60_000 + cancelRetryMs(1));
    at(now + 60_000 + cancelRetryMs(1));
    await runner.alarm();
    expect(api.releaseRunner).toHaveBeenCalledTimes(2);
    at(now + 60_000 + 30_000 + cancelRetryMs(1));
    await runner.alarm();
    expect(api.releaseRunner).toHaveBeenCalledTimes(2);
    expect(api.cancelRunner).not.toHaveBeenCalled();
  });

  test("hands the provider's ref for the machine back on every later call", async () => {
    releasing.on = true;
    api.startRunner.mockResolvedValue({
      ok: true,
      providerRef: "bx_23456789",
      acceptedAt: null,
    });
    await runToUsage();
    const { requestId } = (await row())!;
    expect(api.releaseRunner).toHaveBeenCalledWith(expect.anything(), requestId, "bx_23456789");
    expect(api.runnerUsage).toHaveBeenCalledWith(expect.anything(), requestId, "bx_23456789");
  });

  test("a job's end asks nothing more of an adapter without release()", async () => {
    await runToUsage();
    expect(api.releaseRunner).not.toHaveBeenCalled();
    expect(api.runnerUsage).toHaveBeenCalled();
  });

  test("records the request before asking, then waits three minutes for its job", async () => {
    await start();
    expect(await row()).toMatchObject({
      state: "accepted",
      githubRunnerId: 6,
      jobId: 42,
      memoryGb: 4,
    });
    // The listed price is kept as read and linked to the lease, for its item.
    const db = createDb(env.DB);
    const [link] = await db.select().from(schema.leasePrice);
    expect(link).toMatchObject({
      requestId: (await row())!.requestId,
      item: "machine",
    });
    expect(
      await db
        .select()
        .from(schema.providerListedPrice)
        .where(eq(schema.providerListedPrice.id, link!.listedPriceId)),
    ).toEqual([
      expect.objectContaining({
        provider: "mock",
        priceKey: key,
        item: "machine",
        unit: "machine_minute",
        priceUsd: "0.0036",
        minimumSeconds: 60,
        incrementSeconds: 1,
        entry: expect.objectContaining({ key, price_usd: "0.0036" }),
      }),
    ]);
    expect(api.startRunner.mock.calls[0]![1]).toMatchObject({
      leaseId: (await row())!.requestId,
      shape: { cpus: 2, memoryGib: 4 },
    });
    expect(state.alarm()).toBe(now + ONLINE_DEADLINE_MS);
  });

  test("never asks when D1 can't hold the money or record the request", async () => {
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 down");
        },
      },
    } as never;
    const answer = await new ProviderRunner(memoryState().ctx as never, broken).route(job);
    expect(answer).toEqual({
      ok: false,
      refused: { outcome: "failed", code: "hold_unavailable" },
    });
    expect(api.startRunner).not.toHaveBeenCalled();
  });

  test("a runner that takes its job and finishes has its usage read and saved", async () => {
    await start();
    await runner.inProgress(42, label);
    expect(await row()).toMatchObject({ state: "online", jobId: 42 });

    at(now + 60_000);
    await runner.completed(42, "success", label);
    expect(await row()).toMatchObject({ state: "ended" });
    expect(state.alarm()).toBe(now + 60_000 + 30_000);

    at(now + 90_000);
    await runner.alarm();
    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect((await row())?.usage).toMatchObject(finalUsage);
    expect(state.alarm()).toBeNull();
  });

  test("charges a runner that took its job from the provider's final usage, at its listed price", async () => {
    await runToUsage();
    expect(await receipts_()).toEqual([
      expect.objectContaining({
        requestId: (await row())!.requestId,
        workspaceId: "w1",
        githubAccountId: 7007,
        provider: "mock",
        listedPriceId,
        billedSeconds: 90,
        // 90 s at $0.0036 a minute.
        microsPerMinute: 3600,
        amountMicros: 5400,
        jobId: 42,
        jobStartedAt: new Date(now + 1_000),
        jobCompletedAt: new Date(now + 60_000),
      }),
    ]);
    expect(state.alarm()).toBeNull();
  });

  test("the receipt becomes the job's final cost, in place of its estimate", async () => {
    const db = createDb(env.DB);
    await db.insert(schema.jobTiming).values({
      id: 42,
      installationId: 7,
      repositoryId: 1,
      repositoryFullName: "acme/app",
      runId: 1,
      runAttempt: 1,
      name: "test",
      labels: ["mock"],
      startedAt: new Date(now + 1_000),
      completedAt: new Date(now + 60_000),
      usageType: USAGE_TYPE.credits,
      provider: "mock",
      costMicros: 3540,
      costBasis: COST_BASIS.estimated,
    });
    await runToUsage();
    const [job] = await db.select().from(schema.jobTiming).where(eq(schema.jobTiming.id, 42));
    expect(job).toMatchObject({
      costMicros: 5400,
      costBasis: COST_BASIS.receipt,
    });
  });

  test("a user who cancels a running job still pays for the time it ran", async () => {
    await runToUsage(now + 60_000, "cancelled");
    expect(await receipts_()).toHaveLength(1);
    expect(api.cancelRunner).not.toHaveBeenCalled();
  });

  test("waits for usage to turn final before charging", async () => {
    api.runnerUsage.mockResolvedValueOnce(usage("accruing", 30));
    await runToUsage();
    expect(await receipts_()).toEqual([]);
    const next = state.alarm()!;
    at(next);
    await runner.alarm();
    expect(await receipts_()).toEqual([expect.objectContaining({ billedSeconds: 90 })]);
  });

  test("usage that misses its finality deadline settles at bound B", async () => {
    api.providerApiTerms.mockResolvedValue({
      specVersion: "1.0",
      finalWithinSeconds: 600,
      maxRuntimeSeconds: null,
    });
    api.runnerUsage.mockResolvedValue(usage("accruing", 30));
    await runToUsage();
    for (let i = 0; i < 300 && state.alarm() !== null; i++) {
      at(state.alarm()!);
      await runner.alarm();
    }
    expect(state.alarm()).toBeNull();
    // Read past 10 minutes and the 10-minute grace, not for a week.
    expect(Date.now() - (now + 60_000)).toBeGreaterThanOrEqual(20 * 60_000);
    expect(Date.now() - (now + 60_000)).toBeLessThan(2 * 60 * 60_000);
    // Accepted at `now`, done at +60 s: max(60 s minimum, 60 s + 120 s) = 180 s.
    expect(await receipts_()).toEqual([expect.objectContaining({ billedSeconds: 180 })]);
    expect(await purchases_()).toEqual([expect.objectContaining({ billedSeconds: 180 })]);
  });

  test("retries a receipt D1 refuses until it lands, and charges once", async () => {
    receipts.fail = 2;
    await runToUsage();
    expect(await receipts_()).toEqual([]);
    expect(state.alarm()).toBe(Date.now() + cancelRetryMs(1));
    at(state.alarm()!);
    await runner.alarm();
    at(state.alarm()!);
    await runner.alarm();
    expect(await receipts_()).toHaveLength(1);
    expect(state.alarm()).toBeNull();
    // Later usage, or another alarm, can't charge again.
    api.runnerUsage.mockResolvedValue(usage("final", 900));
    await runner.alarm();
    expect(await receipts_()).toEqual([expect.objectContaining({ billedSeconds: 90 })]);
  });

  test("still charges a runner whose workspace was deleted before its usage was final", async () => {
    await start();
    await runner.inProgress(42, label);
    await env.DB.prepare("delete from github_installation where id = 7").run();
    at(now + 60_000);
    await runner.completed(42, "success", label);
    at(now + 90_000);
    await runner.alarm();
    expect(await receipts_()).toEqual([expect.objectContaining({ githubAccountId: 7007 })]);
  });

  test("never charges a runner cancelled before it took its job", async () => {
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    for (let i = 0; i < 100 && state.alarm() !== null; i++) {
      at(state.alarm()!);
      await runner.alarm();
    }
    expect(api.runnerUsage).toHaveBeenCalled();
    expect(await receipts_()).toEqual([]);
  });

  test("records a purchase at the listed price for a runner that took its job, beside its receipt", async () => {
    await runToUsage();
    expect(await purchases_()).toEqual([
      expect.objectContaining({
        requestId: (await row())!.requestId,
        workspaceId: "w1",
        githubAccountId: 7007,
        provider: "mock",
        listedPriceId,
        billedSeconds: 90,
        microsPerMinute: 3600,
        amountMicros: 5400,
        tookJob: true,
      }),
    ]);
    expect(await receipts_()).toHaveLength(1);
  });

  test("records a purchase, and no receipt, for a runner cancelled before it took its job", async () => {
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    for (let i = 0; i < 100 && state.alarm() !== null; i++) {
      at(state.alarm()!);
      await runner.alarm();
    }
    expect(await purchases_()).toEqual([
      expect.objectContaining({
        requestId: (await row())!.requestId,
        tookJob: false,
        billedSeconds: 90,
      }),
    ]);
    expect(await receipts_()).toEqual([]);
  });

  test("a purchase D1 refuses is retried with its receipt, and each is written once", async () => {
    purchases.fail = 1;
    await runToUsage();
    expect(await purchases_()).toEqual([]);
    expect(await receipts_()).toEqual([]);
    at(state.alarm()!);
    await runner.alarm();
    expect(await purchases_()).toHaveLength(1);
    expect(await receipts_()).toHaveLength(1);
    expect(state.alarm()).toBeNull();
  });

  test("a receipt D1 refuses leaves no purchase and keeps the hold, until all three land together", async () => {
    receipts.fail = 1;
    await runToUsage();
    expect(await purchases_()).toEqual([]);
    expect(await receipts_()).toEqual([]);
    expect(await holds_()).toEqual([expect.objectContaining({ state: "active" })]);
    at(state.alarm()!);
    await runner.alarm();
    expect(await purchases_()).toHaveLength(1);
    expect(await receipts_()).toHaveLength(1);
    expect(await holds_()).toEqual([expect.objectContaining({ state: "settled" })]);
  });

  test("never charges a runner whose job was cancelled or taken first", async () => {
    await start();
    await runner.completed(42, "cancelled", null);
    for (let i = 0; i < 100 && state.alarm() !== null; i++) {
      at(Math.max(Date.now(), state.alarm()!));
      await runner.alarm();
    }
    expect(await receipts_()).toEqual([]);
  });

  describe("holds", () => {
    const held = () => holdMicros(MOCK_PRICE);

    test("holds 15 minutes at the lease's row before asking, and keeps it while the runner waits", async () => {
      await start();
      expect(await holds_()).toEqual([
        expect.objectContaining({
          requestId: (await row())!.requestId,
          workspaceId: "w1",
          label,
          amountMicros: held(),
          state: "active",
        }),
      ]);
      expect(held()).toBe(54_000);
    });

    const minute = 60_000;
    // The alarms that are due up to `end`, each at its own time.
    const alarmsUntil = async (end: number) => {
      const times: number[] = [];
      while (state.alarm() !== null && state.alarm()! <= end) {
        times.push((state.alarm()! - now) / minute);
        at(state.alarm()!);
        await runner.alarm();
      }
      return times;
    };
    const finishAt = async (end: number) => {
      api.runnerUsage.mockResolvedValue(usage("final", (end - now) / 1000));
      at(end);
      await runner.completed(42, "success", label, { startedAt: now, completedAt: end });
      at(end + 30_000);
      await runner.alarm();
    };

    test("a long job's hold grows 15 minutes at a time, up to an hour, and pays for all of it", async () => {
      await start();
      await runner.inProgress(42, label);
      expect(await alarmsUntil(now + 10 * minute)).toEqual([10]);
      expect(await holds_()).toEqual([
        expect.objectContaining({ amountMicros: holdMicros(MOCK_PRICE, 30) }),
      ]);
      expect(await alarmsUntil(now + 59 * minute)).toEqual([25, 40]);
      expect(await holds_()).toEqual([
        expect.objectContaining({ amountMicros: holdMicros(MOCK_PRICE, 60) }),
      ]);
      await finishAt(now + 59 * minute);
      expect(await receipts_()).toEqual([
        expect.objectContaining({ amountMicros: holdMicros(MOCK_PRICE, 59), preCapMicros: null }),
      ]);
    });

    test("a long job the balance can't cover runs on, and is charged what's held", async () => {
      await createDb(env.DB)
        .update(schema.balanceCredit)
        .set({ amountMicros: held() + 1 });
      await start();
      await runner.inProgress(42, label);
      expect(await alarmsUntil(now + 20 * minute)).toEqual([10, 15, 20]);
      expect(api.cancelRunner).not.toHaveBeenCalled();
      await finishAt(now + 22 * minute);
      expect(await receipts_()).toEqual([
        expect.objectContaining({
          amountMicros: held(),
          preCapMicros: holdMicros(MOCK_PRICE, 22),
        }),
      ]);
    });

    test("a hold that couldn't grow does once there's money", async () => {
      const credit = (amountMicros: number) =>
        createDb(env.DB).update(schema.balanceCredit).set({ amountMicros });
      await credit(held() + 1);
      await start();
      await runner.inProgress(42, label);
      await alarmsUntil(now + 10 * minute);
      await credit(1_000_000);
      expect(await alarmsUntil(now + 30 * minute)).toEqual([15, 25]);
      expect(await holds_()).toEqual([
        expect.objectContaining({ amountMicros: holdMicros(MOCK_PRICE, 45) }),
      ]);
    });

    test("two labels can't hold the same money", async () => {
      await createDb(env.DB)
        .update(schema.balanceCredit)
        .set({ amountMicros: held() + 1 });
      expect(await runner.route(job)).toEqual({ ok: true });
      const other = new ProviderRunner(memoryState().ctx as never, env);
      expect(await other.route({ ...job, label: `${label}x` })).toEqual({
        ok: false,
        refused: { outcome: "balance_low" },
      });
    });

    test("a refused start releases its hold", async () => {
      api.startRunner.mockResolvedValue(startAnswer(429, null));
      await start();
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
    });

    test("a runner whose job doesn't reach it by the deadline releases its hold", async () => {
      await start();
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
    });

    test("the receipt settles the hold", async () => {
      await runToUsage();
      expect(await holds_()).toEqual([expect.objectContaining({ state: "settled" })]);
      expect(await receipts_()).toHaveLength(1);
    });

    test("usage above bound B is recorded at the bound, bought and sold", async () => {
      api.runnerUsage.mockResolvedValue(usage("final", 3 * 60 * 60));
      await runToUsage();
      // The job ended 60 s after the provider accepted: 60 s + 120 s grace.
      expect(await receipts_()).toEqual([expect.objectContaining({ billedSeconds: 180 })]);
      expect(await purchases_()).toEqual([expect.objectContaining({ billedSeconds: 180 })]);
      expect((await receipts_())[0]!.amountMicros).toBeLessThanOrEqual(held());
    });

    test("lines of another item aren't owed", async () => {
      api.runnerUsage.mockResolvedValue(usage("final", 90, "egress"));
      await runToUsage();
      expect(await receipts_()).toEqual([
        expect.objectContaining({
          listedPriceId,
          billedSeconds: 0,
          amountMicros: 0,
        }),
      ]);
    });

    test("a start prices the lease at the cheapest row that fits its shape, and asks without naming it", async () => {
      await start();
      expect(api.providerLeasePrice).toHaveBeenCalledWith(
        expect.anything(),
        "mock",
        { os: "linux", arch: "x64", cpus: 2, memoryGib: 4 },
        expect.any(Number),
      );
      expect(api.startRunner.mock.calls[0]![1]).toMatchObject({
        leaseId: (await row())!.requestId,
      });
    });

    test("a route no row fits is refused before anything is held", async () => {
      api.providerLeasePrice.mockResolvedValue({ misfit: true });
      expect(await runner.route(job)).toEqual({
        ok: false,
        refused: { outcome: "cannot_serve", code: "no_fitting_rate" },
      });
      expect(await holds_()).toEqual([]);
    });

    test("a route whose price file can't be read is refused as no price", async () => {
      api.providerLeasePrice.mockResolvedValue(null);
      expect(await runner.route(job)).toEqual({
        ok: false,
        refused: { outcome: "failed", code: "no_price" },
      });
    });

    test("a lease settles at the listed price it was linked to, whatever the file says later", async () => {
      api.providerLeasePrice
        .mockResolvedValueOnce({ price: listed(MOCK_PRICE) })
        .mockResolvedValueOnce({ price: listed(MOCK_PRICE) })
        .mockResolvedValue({ price: listed({ ...MOCK_PRICE, priceUsd: "9" }) });
      await runToUsage();
      expect(await receipts_()).toEqual([
        expect.objectContaining({ listedPriceId, amountMicros: 5400 }),
      ]);
      expect(await purchases_()).toEqual([
        expect.objectContaining({ listedPriceId, amountMicros: 5400 }),
      ]);
    });

    test("a lease whose runner record has no price settles at its lease_price link", async () => {
      await start();
      await runner.inProgress(42, label);
      // A request recorded before lease_price has no price in the runner's own record.
      const kept = state.data.get("state") as {
        requests: Record<string, unknown>[];
      };
      delete kept.requests[0]!.price;
      at(now + 60_000);
      await runner.completed(42, "success", label, {
        startedAt: now,
        completedAt: now + 60_000,
      });
      at(now + 90_000);
      await runner.alarm();
      expect(await receipts_()).toEqual([
        expect.objectContaining({ listedPriceId, amountMicros: 5400 }),
      ]);
    });

    test("a late job the balance can't cover is handed to a takeover", async () => {
      await start();
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      await createDb(env.DB).delete(schema.balanceCredit);
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(1);
      expect(takeover).toHaveBeenCalledTimes(1);
    });
  });

  describe("queue-time routes", () => {
    test("a route holds the money and keeps the label without asking the provider", async () => {
      expect(await runner.route(job)).toEqual({ ok: true });
      expect(api.startRunner).not.toHaveBeenCalled();
      expect(github.mint).not.toHaveBeenCalled();
      expect(await holds_()).toEqual([
        expect.objectContaining({
          holdId: expect.stringContaining(`route:${label}:`),
          requestId: null,
          state: "active",
        }),
      ]);
      // A pick that lost the answer asks again: the one hold stands.
      expect(await runner.route(job)).toEqual({ ok: true });
      expect(await holds_()).toHaveLength(1);
      expect(await runner.route({ ...job, runId: job.runId + 1 })).toEqual({
        ok: false,
        refused: { outcome: "failed", code: "duplicate" },
      });
    });

    test("a route the balance can't cover is refused and keeps nothing", async () => {
      await createDb(env.DB).delete(schema.balanceCredit);
      expect(await runner.route(job)).toEqual({
        ok: false,
        refused: { outcome: "balance_low" },
      });
      expect(await holds_()).toEqual([]);
      expect(state.alarm()).toBeNull();
    });

    test("a burst fills the provider's room, and the next job gets a machine once one ends", async () => {
      room.limits = { vcpus: 20 };
      const leg = (n: number) => {
        const labelled = { ...job, label: `${label}-${n}` };
        const on = new ProviderRunner(memoryState().ctx as never, env);
        return { on, label: labelled.label, route: () => on.route(labelled) };
      };
      const legs = Array.from({ length: 12 }, (_, n) => leg(n));
      const answers = await Promise.all(legs.map(({ route }) => route()));
      const refused = { outcome: "full", code: "provider_limit" };
      expect(answers.filter((answer) => answer.ok)).toHaveLength(10);
      expect(answers.filter((answer) => !answer.ok)).toEqual([
        { ok: false, refused },
        { ok: false, refused },
      ]);
      expect((await holds_()).map((hold) => hold.vcpus)).toEqual(Array(10).fill(2));

      // Its usage isn't read yet, so its hold is still there.
      const first = legs[answers.findIndex((answer) => answer.ok)]!;
      await first.on.queued(queued);
      await first.on.inProgress(42, first.label);
      expect(await leg(12).route()).toEqual({ ok: false, refused });
      await first.on.completed(42, "success", first.label);
      expect((await holds_()).every((hold) => hold.state === "active")).toBe(true);
      expect(await leg(13).route()).toEqual({ ok: true });
      expect(await leg(14).route()).toEqual({ ok: false, refused });
    });

    test("the queued job starts the runner on the label, and its request takes the route's hold", async () => {
      await runner.route(job);
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(1);
      expect(github.mint.mock.calls[0]![2]).toMatchObject({ name: label });
      const request = (await row())!;
      expect(request).toMatchObject({ state: "accepted", jobId: 42 });
      expect(await holds_()).toEqual([
        expect.objectContaining({
          requestId: request.requestId,
          state: "active",
        }),
      ]);
      // A redelivered queued starts nothing more.
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(1);
    });

    test("a route's job runs to a receipt that settles the hold", async () => {
      await runner.route(job);
      await runner.queued(queued);
      await runner.inProgress(42, label);
      at(now + 60_000);
      await runner.completed(42, "success", label, {
        startedAt: now,
        completedAt: now + 60_000,
      });
      at(now + 90_000);
      await runner.alarm();
      expect(await receipts_()).toHaveLength(1);
      expect(await purchases_()).toHaveLength(1);
      expect(await holds_()).toEqual([expect.objectContaining({ state: "settled" })]);
    });

    describe("jobs that share the label", () => {
      const second = { ...queued, jobId: 43, jobName: "build (2)" };
      const requestOf = async (jobId: number) =>
        (await rows()).find((request) => request.jobId === jobId)!;

      test("each gets a runner when they queue together", async () => {
        // GitHub refuses a runner whose name another one has, and answers once every job has queued.
        const names = new Set<string>();
        const answers: (() => void)[] = [];
        github.mint.mockImplementation(async (_token, _repo, { name }: { name: string }) => {
          await new Promise<void>((answer) => answers.push(answer));
          if (names.has(name)) throw Object.assign(new Error("Already exists"), { status: 409 });
          names.add(name);
          return { scope, jit: { runnerId: names.size, encodedJitConfig: "jit" } };
        });
        await runner.route(job);
        const started: Promise<void>[] = [];
        for (const jobId of [42, 43, 44, 45]) {
          started.push(runner.queued({ ...queued, jobId }));
          await vi.waitFor(() => expect(answers).toHaveLength(started.length));
        }
        for (const [i, answer] of answers.entries()) {
          answer();
          await started[i];
        }
        expect([...names]).toEqual([label, `${label}-2`, `${label}-3`, `${label}-4`]);
        expect(api.startRunner).toHaveBeenCalledTimes(4);
        expect(takeover).not.toHaveBeenCalled();
        expect(await holds_()).toHaveLength(4);
      });

      test.each([true, false])(
        "a job on another's runner ends only that one (in_progress delivered: %s)",
        async (delivered) => {
          releasing.on = true;
          await start();
          await runner.queued(second);
          const first = (await requestOf(42)).requestId;
          const other = (await requestOf(43)).requestId;
          if (delivered) {
            await runner.inProgress(42, `${label}-2`);
            await runner.inProgress(43, label);
          }
          at(now + 60_000);
          await runner.completed(42, "success", `${label}-2`);
          await runner.alarm();
          expect(api.releaseRunner.mock.calls.map((call) => call[1])).toEqual([other]);
          expect(api.cancelRunner).not.toHaveBeenCalled();
          expect((await requestOf(43)).requestId).toBe(first);

          await runner.completed(43, "success", label);
          at(now + 90_000);
          await runner.alarm();
          expect(api.releaseRunner.mock.calls.map((call) => call[1])).toEqual([other, first]);
          const receipts = await receipts_();
          expect(receipts.map(({ requestId, jobId }) => [requestId, jobId]).sort()).toEqual(
            [
              [other, 42],
              [first, 43],
            ].sort(),
          );
          expect(takeover).not.toHaveBeenCalled();
        },
      );

      test("a job left without a runner gets a new one", async () => {
        await start();
        // Job 43 takes the runner before its own `queued` reaches us.
        await runner.inProgress(43, label);
        expect(api.startRunner).toHaveBeenCalledTimes(2);
        expect(await requestOf(43)).toMatchObject({ state: "online", githubRunnerId: 6 });
        expect(await requestOf(42)).toMatchObject({ state: "accepted" });
        await runner.queued(second);
        expect(api.startRunner).toHaveBeenCalledTimes(2);
      });

      test("a job taken while its own runner registers starts no machine for it", async () => {
        await start();
        github.mint.mockImplementationOnce(async () => {
          await runner.inProgress(43, label);
          return { scope, jit: { runnerId: 7, encodedJitConfig: "jit" } };
        });
        await runner.queued(second);
        // One for each job: 42's first, which took 43, and the one that replaced it.
        expect(api.startRunner).toHaveBeenCalledTimes(2);
        expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 7);
        expect(takeover).not.toHaveBeenCalled();
      });

      test("one runner that never comes online hands over the job still waiting", async () => {
        await start();
        await runner.queued(second);
        await runner.inProgress(43, label);
        at(now + ONLINE_DEADLINE_MS);
        await runner.alarm();
        expect(takeover).toHaveBeenCalledTimes(1);
        expect(takeover).toHaveBeenCalledWith(
          expect.objectContaining({ jobId: 42, jobName: "build" }),
        );
      });
    });

    test("a route whose run ends before its job queues releases the hold, and only for its own run", async () => {
      const run = { repositoryId: 9, runId: 100, runAttempt: 1 };
      await runner.route(job);
      expect(await runner.runCompleted({ ...run, runId: 101 })).toBe(false);
      expect(await runner.runCompleted({ ...run, runAttempt: 2 })).toBe(false);
      expect(await holds_()).toEqual([expect.objectContaining({ state: "active" })]);
      expect(await runner.runCompleted(run)).toBe(true);
      expect(await holds_()).toEqual([
        expect.objectContaining({
          holdId: expect.stringContaining(`route:${label}:`),
          requestId: null,
          state: "released",
        }),
      ]);
      expect(await runner.runCompleted(run)).toBe(false);
      expect(api.startRunner).not.toHaveBeenCalled();
    });

    test("a route whose job is skipped releases the hold right away", async () => {
      await runner.route(job);
      await runner.completed(42, "skipped", null);
      expect(await holds_()).toEqual([
        expect.objectContaining({
          holdId: expect.stringContaining(`route:${label}:`),
          requestId: null,
          state: "released",
        }),
      ]);
      expect(
        await runner.runCompleted({
          repositoryId: 9,
          runId: 100,
          runAttempt: 1,
        }),
      ).toBe(false);
      await runner.queued(queued);
      expect(api.startRunner).not.toHaveBeenCalled();
    });

    const deliver = (action: "queued" | "completed") => {
      const at = new Date(now).toISOString();
      return processWebhook(
        { ...env, PROVIDER_RUNNER: { getByName: () => runner } } as unknown as Env,
        {
          event: "workflow_job",
          deliveryId: action,
          action,
          receivedAt: at,
          installationId: job.installationId,
          repository: { id: job.repositoryId, fullName: job.repo },
          job: {
            id: queued.jobId,
            runId: job.runId,
            runAttempt: job.runAttempt,
            name: queued.jobName,
            workflowName: queued.workflow,
            status: action,
            conclusion: action === "completed" ? "cancelled" : null,
            labels: [label],
            headBranch: "main",
            headSha: "abc",
            runnerName: null,
            createdAt: at,
            completedAt: action === "completed" ? at : null,
          },
        },
      );
    };

    // All orders of two deliveries each of queued and cancelled, including a restart.
    test.each(["QQCC", "QCQC", "QCCQ", "CQQC", "CQCQ", "CCQQ"])(
      "queue and cancel deliveries %s release the hold and never start twice",
      async (events) => {
        await runner.route(job);
        for (const [i, event] of [...events].entries()) {
          if (i === 2) runner = new ProviderRunner(state.ctx as never, env);
          const result = await deliver(event === "Q" ? "queued" : "completed");
          expect(result).toMatchObject({ handler: "provider_api_job", provider: "mock" });
        }
        await runner.runCompleted({ repositoryId: 9, runId: 100, runAttempt: 1 });
        await runner.alarm();
        const starts = events.startsWith("Q") ? 1 : 0;
        expect(github.mint).toHaveBeenCalledTimes(starts);
        expect(api.startRunner).toHaveBeenCalledTimes(starts);
        expect(api.cancelRunner).toHaveBeenCalledTimes(starts);
        expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
        expect(await receipts_()).toEqual([]);
        expect(takeover).not.toHaveBeenCalled();
      },
    );

    test("a cancellation during GitHub registration stops the provider start", async () => {
      await runner.route(job);
      github.mint.mockImplementationOnce(async () => {
        await deliver("completed");
        return { scope, jit: { runnerId: 6, encodedJitConfig: "jit2" } };
      });
      await deliver("queued");
      await deliver("queued");
      expect(api.startRunner).not.toHaveBeenCalled();
      expect(github.deleteRunner).toHaveBeenCalledExactlyOnceWith("ghs_test", scope, 6);
      expect(takeover).not.toHaveBeenCalled();
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
    });

    test("a job cancelled before its queued reaches us starts no runner", async () => {
      await runner.route(job);
      await runner.completed(42, "cancelled", null);
      await runner.queued(queued);
      expect(api.startRunner).not.toHaveBeenCalled();
      expect(await row()).toBeUndefined();
      // The run's end still releases the route's hold.
      await runner.runCompleted({ repositoryId: 9, runId: 100, runAttempt: 1 });
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
      // Another job on the label still gets a runner.
      await runner.queued({ ...queued, jobId: 43 });
      expect(api.startRunner).toHaveBeenCalledTimes(1);
    });

    test("a re-run that queues on a route released with its run places a hold of its own", async () => {
      await runner.route(job);
      await runner.runCompleted({ repositoryId: 9, runId: 100, runAttempt: 1 });
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(1);
      const request = (await row())!;
      expect(await holds_()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            holdId: expect.stringContaining(`route:${label}:`),
            requestId: null,
            state: "released",
          }),
          expect.objectContaining({
            requestId: request.requestId,
            state: "active",
          }),
        ]),
      );
    });

    test("a run that ends after its job queued leaves the request's hold alone", async () => {
      await runner.route(job);
      await runner.queued(queued);
      expect(
        await runner.runCompleted({
          repositoryId: 9,
          runId: 100,
          runAttempt: 1,
        }),
      ).toBe(false);
      expect(await holds_()).toEqual([expect.objectContaining({ state: "active" })]);
    });

    test("a provider that refuses the queued job releases the hold and hands the job to a takeover", async () => {
      api.startRunner.mockResolvedValue(startAnswer(429, null));
      await runner.route(job);
      await runner.queued(queued);
      expect(takeover).toHaveBeenCalledTimes(1);
      expect(github.deleteRunner).toHaveBeenCalled();
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
    });

    test("tells the Router's backoff what the provider answered at queue time", async () => {
      api.startRunner.mockResolvedValue(startAnswer(500, null));
      await runner.route(job);
      await runner.queued(queued);
      expect(providerAnswered).toHaveBeenCalledWith(
        "mock",
        expect.objectContaining({ outcome: "failed" }),
        null,
      );
      api.startRunner.mockResolvedValue(accepted);
      await runner.queued({ ...queued, jobId: 43 });
      expect(providerAnswered).toHaveBeenLastCalledWith("mock", null, null);
    });

    test("passes a full provider's wait to the Router's backoff", async () => {
      api.startRunner.mockResolvedValue({
        ok: false,
        refusal: {
          code: "rate_limited",
          detailCode: "rate_limited",
          outcome: "failed",
          retryAfterSeconds: 412,
        },
        message: "start limit full",
      });
      await runner.route(job);
      await runner.queued(queued);
      expect(providerAnswered).toHaveBeenCalledWith(
        "mock",
        { outcome: "full", code: "rate_limited" },
        412,
      );
    });

    test("a route whose hold was swept places a fresh one when its job queues", async () => {
      await runner.route(job);
      await createDb(env.DB).update(schema.balanceHold).set({ state: "released" });
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(1);
      expect((await holds_()).map((h) => h.state).sort()).toEqual(["active", "released"]);
    });
  });

  describe("moving to the next provider", () => {
    const moved = "relayrunner-groundbox-2cpu-a1b2c3d4e5f6-2";
    const full = startAnswer(429, null);
    const asked = () => api.startRunner.mock.calls.map(([account]) => account.provider);
    const byProvider = async () =>
      Object.fromEntries((await rows()).map((each) => [each.provider, each]));

    afterEach(forgetCatalog);
    beforeEach(async () => {
      await createDb(env.DB).insert(schema.provider).values({
        id: "groundbox",
        name: "Groundbox",
        summary: "",
        labels: "x",
        prefixes: [],
        updatedBy: "op",
        updatedAt: new Date(),
        balanceMethodEnabled: true,
      });
      forgetCatalog();
      github.mint.mockReset();
      for (const runnerId of [6, 7, 8, 9])
        github.mint.mockResolvedValueOnce({ scope, jit: { runnerId, encodedJitConfig: "jit" } });
    });

    test("a refused job runs on the next one, at that one's price, with no takeover", async () => {
      const price = { ...MOCK_PRICE, priceUsd: "0.0072" };
      api.providerLeasePrice.mockImplementation(async (_db: unknown, provider: string) => ({
        price: listed(provider === "groundbox" ? price : MOCK_PRICE),
      }));
      api.startRunner.mockResolvedValueOnce(full);
      await start();
      expect(asked()).toEqual(["mock", "groundbox"]);
      expect(github.mint.mock.calls[1]![2]).toEqual({ name: moved, labels: [label] });
      expect(github.deleteRunner).toHaveBeenCalledExactlyOnceWith("ghs_test", scope, 6);
      expect(await byProvider()).toMatchObject({
        mock: { state: "refused", jobId: 42 },
        groundbox: { state: "accepted", jobId: 42 },
      });
      expect(await holds_()).toEqual([
        expect.objectContaining({ provider: "mock", state: "released" }),
        expect.objectContaining({
          provider: "groundbox",
          state: "active",
          amountMicros: holdMicros(price),
        }),
      ]);
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(2);

      await runner.inProgress(42, moved);
      at(now + 60_000);
      await runner.completed(42, "success", moved);
      at(now + 90_000);
      await runner.alarm();
      expect(await receipts_()).toEqual([
        expect.objectContaining({ provider: "groundbox", amountMicros: 10_800, jobId: 42 }),
      ]);
      // The refused start is cancelled at the provider that refused it, and nowhere else.
      expect(api.cancelRunner.mock.calls.map(([account]) => account.provider)).toEqual(["mock"]);
      expect(takeover).not.toHaveBeenCalled();
      expect(state.alarm()).toBeNull();
    });

    test("a job whose runner never comes online moves too, and only when it still waits", async () => {
      await start();
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect(asked()).toEqual(["mock", "groundbox"]);
      expect(await byProvider()).toMatchObject({
        mock: { state: "cancelled", cancelReason: "not_online" },
        groundbox: { state: "accepted" },
      });
      expect(takeover).not.toHaveBeenCalled();
      expect((await holds_()).map(({ state }) => state)).toEqual(["released", "active"]);

      // GitHub says it's running, though its webhook never came.
      github.job.mockResolvedValue({ status: "in_progress", runnerName: "x", runnerId: 1 });
      at(now + 2 * ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect(api.startRunner).toHaveBeenCalledTimes(2);
      expect((await byProvider()).groundbox).toMatchObject({ cancelReason: "not_needed" });
      expect(takeover).not.toHaveBeenCalled();
    });

    test("when none takes it, one takeover ends the job and names them", async () => {
      api.startRunner.mockResolvedValue(full);
      await start();
      expect(asked()).toEqual(["mock", "groundbox"]);
      expect(takeover).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          jobId: 42,
          key: "mock",
          label,
          failed: "the provider refused a runner for the job (full), and neither could Groundbox",
        }),
      );
      expect((await holds_()).map(({ state }) => state)).toEqual(["released", "released"]);
      await runner.queued(queued);
      expect(api.startRunner).toHaveBeenCalledTimes(2);
    });

    test("a test job of one provider never moves, and its takeover is told so", async () => {
      api.startRunner.mockResolvedValue(full);
      await runner.route({ ...job, only: true });
      await runner.queued(queued);
      expect(asked()).toEqual(["mock"]);
      expect(takeover).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ key: "mock", only: true }),
      );
    });

    test("a provider with no room is asked last, once the others refused", async () => {
      room.limits = { vcpus: 0 };
      room.of = "groundbox";
      api.startRunner.mockResolvedValueOnce(full).mockResolvedValueOnce(accepted);
      await start();
      expect(asked()).toEqual(["mock", "groundbox"]);

      // A job that shares the label had no hold at the pick, so its room is checked here.
      room.of = "mock";
      api.startRunner.mockClear();
      await runner.queued({ ...queued, jobId: 43 });
      expect(asked()).toEqual(["groundbox"]);
      expect(takeover).not.toHaveBeenCalled();
    });

    test("a job the balance can't cover at the next one's price is handed over", async () => {
      await createDb(env.DB).update(schema.balanceCredit).set({ amountMicros: 216_000 });
      api.providerLeasePrice.mockImplementation(async (_db: unknown, provider: string) => ({
        price: listed({ ...MOCK_PRICE, ...(provider === "groundbox" && { priceUsd: "1" }) }),
      }));
      api.startRunner.mockResolvedValue(full);
      await start();
      expect(asked()).toEqual(["mock"]);
      expect(github.mint).toHaveBeenCalledTimes(1);
      expect(takeover).toHaveBeenCalledTimes(1);
    });

    test.each(["refused", "not online"])(
      "a job cancelled between two providers (%s) goes nowhere",
      async (how) => {
        const cancel = () => runner.completed(42, "cancelled", null);
        if (how === "refused") {
          providerAnswered.mockImplementationOnce(cancel);
          api.startRunner.mockResolvedValueOnce(full);
          await start();
        } else {
          await start();
          github.mint.mockReset().mockImplementationOnce(async () => {
            await cancel();
            return { scope, jit: { runnerId: 7, encodedJitConfig: "jit" } };
          });
          at(now + ONLINE_DEADLINE_MS);
          await runner.alarm();
          expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 7);
        }
        await runner.queued(queued);
        expect(asked()).toEqual(["mock"]);
        expect((await holds_()).every(({ state }) => state === "released")).toBe(true);
        expect(takeover).not.toHaveBeenCalled();
      },
    );

    test("goes on after a restart in the middle of a start", async () => {
      api.startRunner.mockImplementationOnce(() => new Promise(() => {}));
      await runner.route(job);
      void runner.queued(queued);
      await vi.waitFor(() => expect(api.startRunner).toHaveBeenCalled());
      const restarted = new ProviderRunner(state.ctx as never, env);
      at(now + 31_000);
      await restarted.alarm();
      expect(asked()).toEqual(["mock"]);
      at(state.alarm()!);
      await restarted.alarm();
      expect(asked()).toEqual(["mock", "groundbox"]);
      expect(takeover).not.toHaveBeenCalled();
    });

    test("goes on after a restart before the provider was asked, and gives the hold back", async () => {
      github.mint.mockReset().mockImplementationOnce(() => new Promise(() => {}));
      await runner.route(job);
      void runner.queued(queued);
      await vi.waitFor(() => expect(github.mint).toHaveBeenCalled());
      github.mint.mockResolvedValue({ scope, jit: { runnerId: 7, encodedJitConfig: "jit" } });
      const restarted = new ProviderRunner(state.ctx as never, env);
      at(state.alarm()!);
      await restarted.alarm();
      expect(asked()).toEqual(["mock"]);
      expect((await holds_()).map(({ state }) => state).sort()).toEqual(["active", "released"]);
    });

    test("a first runner that takes the job after all stops the second", async () => {
      await start();
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      await runner.inProgress(42, label);
      at(now + 2 * ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect((await byProvider()).groundbox).toMatchObject({ cancelReason: "not_needed" });
      expect(api.startRunner).toHaveBeenCalledTimes(2);
      expect(takeover).not.toHaveBeenCalled();
    });

    test("goes on after a restart while the providers are read", async () => {
      // The catalog read never comes back.
      const never = () => new Promise(() => {});
      const pending = { bind: () => pending, all: never, raw: never, run: never, first: never };
      const reads = vi.fn(() => pending);
      const DB = {
        prepare: (sql: string) => (sql.includes('from "provider"') ? reads() : env.DB.prepare(sql)),
        batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
      };
      await runner.route(job);
      void new ProviderRunner(state.ctx as never, { ...env, DB } as never).queued(queued);
      await vi.waitFor(() => expect(reads).toHaveBeenCalled());
      expect(api.startRunner).not.toHaveBeenCalled();
      forgetCatalog();
      const restarted = new ProviderRunner(state.ctx as never, env);
      at(state.alarm()!);
      await restarted.alarm();
      expect(asked()).toEqual(["mock"]);
      expect(await row()).toMatchObject({ state: "accepted", jobId: 42 });
    });

    test("a restart once a provider accepted starts no second machine", async () => {
      providerAnswered.mockImplementationOnce(() => new Promise(() => {}));
      await runner.route(job);
      void runner.queued(queued);
      await vi.waitFor(() => expect(providerAnswered).toHaveBeenCalled());
      const restarted = new ProviderRunner(state.ctx as never, env);
      at(now + 65_000);
      await restarted.alarm();
      expect(api.startRunner).toHaveBeenCalledTimes(1);
      expect(await holds_()).toHaveLength(1);
      // The next thing due is the runner's own deadline.
      expect(state.alarm()).toBeGreaterThan(now + 65_000);
    });

    test.each(["in_progress", "cancelled"])(
      "a job that is %s while its late runner is removed starts no other",
      async (event) => {
        await start();
        github.deleteRunner.mockImplementationOnce(async () => {
          if (event === "in_progress") await runner.inProgress(42, label);
          else await runner.completed(42, "cancelled", null);
        });
        at(now + ONLINE_DEADLINE_MS);
        await runner.alarm();
        expect(asked()).toEqual(["mock"]);
        expect(api.cancelRunner.mock.calls.map((call) => call[2])).toEqual(
          event === "in_progress" ? [] : ["job_cancelled"],
        );
        expect(await row()).toMatchObject({
          state: event === "in_progress" ? "online" : "cancelled",
        });
        expect(takeover).not.toHaveBeenCalled();
      },
    );

    test("a runner GitHub names on the job counts as online, though it isn't listed busy", async () => {
      await start();
      github.job.mockResolvedValue({ status: "in_progress", runnerName: label, runnerId: 6 });
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect(api.cancelRunner).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ state: "online" });
    });

    test("a job given another's runner goes on when that one is refused", async () => {
      await start();
      // Job 43 is refused, and takes 42's runner while its next provider is asked.
      api.startRunner.mockResolvedValueOnce(full).mockImplementationOnce(async () => {
        await runner.inProgress(43, label);
        return full;
      });
      await runner.queued({ ...queued, jobId: 43, jobName: "build (2)" });
      expect(asked()).toEqual(["mock", "mock", "groundbox"]);
      expect(state.alarm()).toBeLessThanOrEqual(now + 60_000);
      at(state.alarm()!);
      await runner.alarm();
      at(now + 60_000);
      await runner.alarm();
      // 42 was refused by Groundbox, so it goes back to the mock, which hasn't refused it.
      expect(asked()).toEqual(["mock", "mock", "groundbox", "mock"]);
      expect((await rows()).filter(({ state }) => state === "accepted")).toEqual([
        expect.objectContaining({ jobId: 42, provider: "mock" }),
      ]);
      expect(takeover).not.toHaveBeenCalled();
    });

    describe("GitHub fails to register its runner", () => {
      let waits: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        waits = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
          queueMicrotask(run);
        }) as never);
        github.mint.mockReset();
      });
      afterEach(() => waits.mockRestore());
      const delays = () => waits.mock.calls.map((call: unknown[]) => call[1]);

      test("once: it's registered under a new name", async () => {
        github.mint
          .mockRejectedValueOnce(new GitHubError(503, "unavailable"))
          .mockResolvedValueOnce({ scope, jit: { runnerId: 6, encodedJitConfig: "jit" } });
        await start();
        expect(delays()).toEqual([1000]);
        expect(github.mint.mock.calls.map((call) => call[2].name)).toEqual([label, `${label}-2`]);
        expect(asked()).toEqual(["mock"]);
        expect(await holds_()).toHaveLength(1);
        expect(takeover).not.toHaveBeenCalled();
      });

      test.each([
        ["every time", 503, [1000, 3000]],
        ["for good", 403, []],
      ])("%s (%i): the job is handed over", async (_, status, waited) => {
        github.mint.mockRejectedValue(new GitHubError(status, "no"));
        await start();
        expect(delays()).toEqual(waited);
        expect(asked()).toEqual([]);
        expect(takeover).toHaveBeenCalledTimes(1);
        expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
      });
    });

    test("a provider that said to wait isn't asked", async () => {
      providerBackingOff.mockImplementation(async (provider: string) => provider === "groundbox");
      api.startRunner.mockResolvedValue(full);
      await start();
      expect(asked()).toEqual(["mock"]);
      expect(takeover).toHaveBeenCalledTimes(1);
    });

    test("moves a job whose runner was started before jobs could move", async () => {
      await start();
      const kept = state.data.get("state") as { requests: object[]; searches?: unknown };
      delete kept.searches;
      delete (kept.requests[0] as { provider?: string }).provider;
      at(now + ONLINE_DEADLINE_MS);
      await runner.alarm();
      expect(asked()).toEqual(["mock", "groundbox"]);
    });
  });

  test("a late start answer preserves the job's cancellation", async () => {
    api.startRunner.mockImplementationOnce(async () => {
      await runner.completed(42, "cancelled", null);
      return accepted;
    });
    await start();
    await runner.queued(queued);
    await runner.alarm();
    expect(api.startRunner).toHaveBeenCalledOnce();
    expect(api.cancelRunner).toHaveBeenCalledOnce();
    expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
    expect(await row()).toMatchObject({ state: "cancelled", cancelReason: "job_cancelled" });
  });

  test.each([
    ["before", false],
    ["after", true],
  ])(
    "a refusal %s the provider confirms the cancel preserves the job's cancellation",
    async (_when, confirmed) => {
      api.startRunner.mockImplementationOnce(async () => {
        await runner.completed(42, "cancelled", null);
        if (confirmed) await runner.alarm();
        return startAnswer(429, null);
      });
      await start();
      await runner.alarm();
      // The refused start is still followed by a cancel of its own.
      expect(api.cancelRunner).toHaveBeenCalledTimes(confirmed ? 2 : 1);
      expect(await holds_()).toEqual([expect.objectContaining({ state: "released" })]);
      expect(await row()).toMatchObject({
        state: "cancelled",
        cancelReason: "job_cancelled",
        refusal: expect.any(String),
      });
    },
  );

  test("a completed naming the runner counts as run, even with no in_progress", async () => {
    await start();
    await runner.completed(42, "success", label);
    expect(await row()).toMatchObject({ state: "ended" });
    expect(api.cancelRunner).not.toHaveBeenCalled();
  });

  test("cancels a runner whose job never ran on it, and hands the job to a takeover", async () => {
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 6);
    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "not_online",
    );
    expect(takeover).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 42,
        key: "mock",
        label,
        failed: expect.any(String),
      }),
    );
    expect(await row()).toMatchObject({
      state: "cancelled",
      cancelReason: "not_online",
    });
  });

  test("a re-run on the same label gets a runner of its own", async () => {
    await start();
    await runner.inProgress(42, label);
    await runner.completed(42, "failure", label);

    await runner.queued({ ...queued, jobId: 43 });
    expect(api.startRunner).toHaveBeenCalledTimes(2);
    expect(github.mint.mock.calls[1]![2]).toEqual({
      name: `${label}-2`,
      labels: [label],
    });
    expect((await rows()).map((r) => r.jobId).sort()).toEqual([42, 43]);
  });

  test("the same queued webhook twice starts one runner", async () => {
    await runner.route(job);
    await Promise.all([runner.queued(queued), runner.queued(queued)]);
    await runner.queued(queued);
    expect(api.startRunner).toHaveBeenCalledTimes(1);
  });

  test("a start that never answers is cancelled, and a 404 settles only after ten minutes", async () => {
    api.startRunner.mockResolvedValue(noAnswer);
    api.cancelRunner.mockResolvedValue("unknown");
    await start();
    expect(takeover).toHaveBeenCalledWith(expect.objectContaining({ jobId: 42 }));
    await runner.alarm();
    expect((await row())?.cancelledAt).toBeNull();
    at(now + 11 * 60_000);
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(2);
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("an answered refusal is followed by a DELETE, unless the provider already cancelled the lease", async () => {
    api.startRunner.mockResolvedValue(
      startAnswer(504, { error: { code: "timeout", outcome: "unknown" } }),
    );
    await start();
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "not_needed",
    );
    expect((await row())?.cancelledAt).not.toBeNull();

    api.cancelRunner.mockClear();
    const body = {
      error: {
        code: "conflict",
        outcome: "failed",
        detail_code: "lease_cancelled",
      },
    };
    api.startRunner.mockResolvedValue(startAnswer(409, body));
    const other = new ProviderRunner(memoryState().ctx as never, env);
    await other.route(job);
    await other.queued(queued);
    await other.alarm();
    expect(api.cancelRunner).not.toHaveBeenCalled();
  });

  test("a start whose call never came back is settled by the dead-man timer", async () => {
    api.startRunner.mockImplementation(() => new Promise(() => {}));
    await runner.route(job);
    void runner.queued(queued);
    await vi.waitFor(() => expect(api.startRunner).toHaveBeenCalled());
    // The object restarts mid-call: a fresh instance over the same storage.
    const restarted = new ProviderRunner(state.ctx as never, env);
    at(now + 31_000);
    await restarted.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 6);
    expect(await row()).toMatchObject({
      state: "refused",
      refusal: "no_answer",
    });
    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "not_online",
    );
  });

  test("a runner GitHub lists busy at the deadline counts as online", async () => {
    github.runnerBusy.mockResolvedValue(true);
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ state: "online" });
  });

  test("asks GitHub again when it can't say whether the runner is busy", async () => {
    github.runnerBusy.mockResolvedValue(null);
    await start();
    let t = now + ONLINE_DEADLINE_MS;
    for (let i = 0; i < 4; i++) {
      at(t);
      await runner.alarm();
      expect(api.cancelRunner).not.toHaveBeenCalled();
      t += 30_000;
    }
    at(t);
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(1);
    expect(github.runnerBusy).toHaveBeenCalledTimes(5);
  });

  test("checks with the provider when an online runner's job never reports completed", async () => {
    await start();
    await runner.inProgress(42, label);
    // Its hold grows first (holds).
    while (state.alarm()! <= now + 60 * 60_000) {
      at(state.alarm()!);
      await runner.alarm();
    }
    expect(api.runnerStatus).not.toHaveBeenCalled();
    const checkAt = state.alarm()!;

    api.runnerStatus.mockResolvedValue("ended");
    at(checkAt);
    await runner.alarm();
    expect(await row()).toMatchObject({ state: "ended" });
    expect(api.runnerUsage).toHaveBeenCalled();
  });

  test("retries a cancel the provider doesn't confirm, with backoff", async () => {
    api.cancelRunner.mockResolvedValue(false);
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(state.alarm()).toBe(now + ONLINE_DEADLINE_MS + cancelRetryMs(1));

    api.cancelRunner.mockResolvedValue("cancelled");
    at(now + ONLINE_DEADLINE_MS + cancelRetryMs(1));
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(2);
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("counts the wait for the next cancel from the provider's answer", async () => {
    const answeredAt = now + ONLINE_DEADLINE_MS + 5_000;
    api.cancelRunner.mockImplementationOnce(async () => {
      at(answeredAt);
      return false;
    });
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(state.alarm()).toBe(answeredAt + 1000);
  });

  test("a job cancelled before the runner took it cancels the runner", async () => {
    await start();
    await runner.completed(42, "cancelled", null);
    await runner.alarm();

    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "job_cancelled",
    );
    expect(takeover).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      state: "cancelled",
      cancelReason: "job_cancelled",
    });
  });

  test("a cancel that reaches us before its queued cancels the waiting runner when queued comes", async () => {
    await start();
    await runner.completed(42, "cancelled", null);
    await runner.queued(queued);
    await runner.alarm();

    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "job_cancelled",
    );
    expect(await row()).toMatchObject({
      state: "cancelled",
      cancelReason: "job_cancelled",
    });
  });

  test("a late webhook after the runner is done changes nothing", async () => {
    await start();
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    await runner.inProgress(42, label);
    expect(await row()).toMatchObject({ state: "cancelled" });
  });
});

describe("cancelRetryMs", () => {
  test("tries again after a second, then doubles from 30 s up to an hour", () => {
    expect([1, 2, 3, 4, 20].map(cancelRetryMs)).toEqual([1000, 30_000, 60_000, 120_000, 3_600_000]);
  });
});

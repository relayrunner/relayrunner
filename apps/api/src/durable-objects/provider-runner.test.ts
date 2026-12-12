import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  token: vi.fn(async () => "ghs_test"),
  deleteRunner: vi.fn(async () => undefined),
  runnerBusy: vi.fn(async (): Promise<boolean | null> => false),
  mint: vi.fn(),
}));
const api = vi.hoisted(() => ({
  account: vi.fn(),
  startRunner: vi.fn(),
  cancelRunner: vi.fn(),
  runnerUsage: vi.fn(),
  runnerStatus: vi.fn(),
}));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: github.token,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: github.deleteRunner,
  runnerBusy: github.runnerBusy,
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: github.mint,
}));
vi.mock("../sandboxes/provider-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandboxes/provider-api.ts")>()),
  providerApiAdapter: () => ({ account: api.account }),
  startRunner: api.startRunner,
  cancelRunner: api.cancelRunner,
  runnerUsage: api.runnerUsage,
  runnerStatus: api.runnerStatus,
}));

const { ProviderRunner, ONLINE_DEADLINE_MS, cancelRetryMs } = await import("./provider-runner.ts");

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
const minted = { runnerId: 5, scope, jitConfig: "jit" };
const queued = {
  jobId: 42,
  jobName: "build",
  workflow: "CI",
  installationId: 7,
  queuedAt: 1,
};
const accepted = {
  answer: { status: 202, body: { rate: "r" } },
  outcome: { ok: true, rate: "r", runnerId: null },
};
const noAnswer = {
  answer: null,
  outcome: { ok: false, reason: "error", message: "timeout" },
};

describe("ProviderRunner", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let runner: InstanceType<typeof ProviderRunner>;
  const takeover = vi.fn();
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
    api.account.mockResolvedValue({
      provider: "mock",
      baseUrl: "https://m",
      key: "k",
      customer: "c",
    });
    api.startRunner.mockResolvedValue(accepted);
    api.cancelRunner.mockResolvedValue("cancelled");
    api.runnerUsage.mockResolvedValue({
      status: "final",
      rate: "r",
      billed_seconds: 60,
    });
    api.runnerStatus.mockResolvedValue("running");
    takeover.mockReset().mockResolvedValue(true);
    env = {
      ...(await createTestEnv()),
      PROVIDER_TAKEOVER: { getByName: () => ({ start: takeover }) },
    } as unknown as Env;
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

  test("records the request before asking, then waits three minutes for its job", async () => {
    expect(await runner.start(job, minted)).toEqual({ ok: true, rate: "r" });
    expect(await row()).toMatchObject({
      state: "accepted",
      rate: "r",
      githubRunnerId: 5,
    });
    expect(api.startRunner.mock.calls[0]![2]).toEqual({
      requestId: (await row())!.requestId,
    });
    expect(state.alarm()).toBe(now + ONLINE_DEADLINE_MS);
  });

  test("a second start for the same label is refused", async () => {
    await runner.start(job, minted);
    expect(await runner.start(job, minted)).toEqual({
      ok: false,
      refused: { outcome: "failed", code: "duplicate" },
    });
    expect(api.startRunner).toHaveBeenCalledTimes(1);
  });

  test("never asks when the request can't be recorded", async () => {
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 down");
        },
      },
    } as never;
    const answer = await new ProviderRunner(memoryState().ctx as never, broken).start(job, minted);
    expect(answer).toEqual({
      ok: false,
      refused: { outcome: "failed", code: "record_unavailable" },
    });
    expect(api.startRunner).not.toHaveBeenCalled();
  });

  test("a runner that takes its job and finishes has its usage read and saved", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
    await runner.inProgress(42, label);
    expect(await row()).toMatchObject({ state: "online", jobId: 42 });

    at(now + 60_000);
    await runner.completed(42, "success", label);
    expect(await row()).toMatchObject({ state: "ended" });
    expect(state.alarm()).toBe(now + 60_000 + 30_000);

    at(now + 90_000);
    await runner.alarm();
    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect((await row())?.usage).toMatchObject({
      status: "final",
      billed_seconds: 60,
    });
    expect(state.alarm()).toBeNull();
  });

  test("a completed naming the runner counts as run, even with no in_progress", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
    await runner.completed(42, "success", label);
    expect(await row()).toMatchObject({ state: "ended" });
    expect(api.cancelRunner).not.toHaveBeenCalled();
  });

  test("cancels a runner whose job never ran on it, and hands the job to a takeover", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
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

  test("a label with no job by the deadline is cancelled as not needed, with no takeover", async () => {
    await runner.start(job, minted);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(api.cancelRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "not_needed",
    );
    expect(takeover).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({
      state: "cancelled",
      cancelReason: "not_needed",
    });
  });

  test("a job that queues after its runner was given up on gets a fresh runner", async () => {
    await runner.start(job, minted);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    at(now + 5 * 60_000);
    await runner.queued(queued);
    expect(github.mint.mock.calls[0]![2]).toEqual({
      name: `${label}-2`,
      labels: [label],
    });
    expect(api.startRunner).toHaveBeenCalledTimes(2);
    expect(api.startRunner.mock.calls[1]![1]).toMatchObject({
      jitConfig: "jit2",
      jobId: 42,
    });
    const late = (await rows()).find((r) => r.githubRunnerId === 6);
    expect(late).toMatchObject({ state: "accepted", jobId: 42 });

    await runner.inProgress(42, `${label}-2`);
    expect((await rows()).find((r) => r.githubRunnerId === 6)).toMatchObject({
      state: "online",
    });
    expect(takeover).not.toHaveBeenCalled();
  });

  test("a re-run on the same label gets a runner of its own", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
    await runner.inProgress(42, label);
    await runner.completed(42, "failure", label);

    await runner.queued({ ...queued, jobId: 43 });
    expect(api.startRunner).toHaveBeenCalledTimes(2);
    expect((await rows()).find((r) => r.githubRunnerId === 6)).toMatchObject({
      jobId: 43,
    });
  });

  test("the same queued webhook twice starts one late runner", async () => {
    await runner.start(job, minted);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    await Promise.all([runner.queued(queued), runner.queued(queued)]);
    await runner.queued(queued);
    expect(api.startRunner).toHaveBeenCalledTimes(2);
  });

  test("a late job the provider refuses is ended and its relay re-run", async () => {
    await runner.start(job, minted);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    api.startRunner.mockResolvedValue({
      answer: { status: 429, body: null },
      outcome: { ok: false, reason: "full", message: "full" },
    });

    await runner.queued(queued);
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 6);
    expect(takeover).toHaveBeenCalledWith(expect.objectContaining({ jobId: 42 }));
  });

  test("a start that never answers is cancelled, and a 404 settles only after ten minutes", async () => {
    api.startRunner.mockResolvedValue(noAnswer);
    api.cancelRunner.mockResolvedValue("unknown");
    expect(await runner.start(job, minted)).toEqual({
      ok: false,
      refused: { outcome: "no_answer" },
    });
    await runner.alarm();
    expect((await row())?.cancelledAt).toBeNull();
    at(now + 11 * 60_000);
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(2);
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("a start whose call never came back is settled by the dead-man timer", async () => {
    api.startRunner.mockImplementation(() => new Promise(() => {}));
    void runner.start(job, minted);
    await vi.waitFor(() => expect(api.startRunner).toHaveBeenCalled());
    // The object restarts mid-call: a fresh instance over the same storage.
    const restarted = new ProviderRunner(state.ctx as never, env);
    at(now + 31_000);
    await restarted.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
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
    await runner.start(job, minted);
    await runner.queued(queued);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ state: "online" });
  });

  test("asks GitHub again when it can't say whether the runner is busy", async () => {
    github.runnerBusy.mockResolvedValue(null);
    await runner.start(job, minted);
    await runner.queued(queued);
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
    await runner.start(job, minted);
    await runner.queued(queued);
    await runner.inProgress(42, label);
    const checkAt = state.alarm()!;
    expect(checkAt).toBeGreaterThan(now + 60 * 60_000);

    api.runnerStatus.mockResolvedValue("ended");
    at(checkAt);
    await runner.alarm();
    expect(await row()).toMatchObject({ state: "ended" });
    expect(api.runnerUsage).toHaveBeenCalled();
  });

  test("retries a cancel the provider doesn't confirm, with backoff", async () => {
    api.cancelRunner.mockResolvedValue(false);
    await runner.start(job, minted);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    expect(state.alarm()).toBe(now + ONLINE_DEADLINE_MS + cancelRetryMs(1));

    api.cancelRunner.mockResolvedValue("cancelled");
    at(now + ONLINE_DEADLINE_MS + cancelRetryMs(1));
    await runner.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(2);
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("a job cancelled before the runner took it cancels the runner", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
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

  test("a late webhook after the runner is done changes nothing", async () => {
    await runner.start(job, minted);
    await runner.queued(queued);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    await runner.inProgress(42, label);
    expect(await row()).toMatchObject({ state: "cancelled" });
  });
});

describe("cancelRetryMs", () => {
  test("doubles from 30 s up to an hour", () => {
    expect([1, 2, 3, 20].map(cancelRetryMs)).toEqual([30_000, 60_000, 120_000, 3_600_000]);
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { readRequest, recordRequest } from "../sandboxes/provider-api-store.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  token: vi.fn(async () => "ghs_test"),
  deleteRunner: vi.fn(async () => undefined),
  runnerBusy: vi.fn(async () => false),
}));
const api = vi.hoisted(() => ({
  account: vi.fn(),
  cancelRunner: vi.fn(),
  runnerUsage: vi.fn(),
}));
vi.mock("../github/github-app.ts", () => ({ appInstallationToken: github.token }));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: github.deleteRunner,
  runnerBusy: github.runnerBusy,
}));
vi.mock("../sandboxes/provider-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandboxes/provider-api.ts")>()),
  providerApiAdapter: () => ({ account: api.account }),
  cancelRunner: api.cancelRunner,
  runnerUsage: api.runnerUsage,
}));

const { ProviderRunner, ONLINE_DEADLINE_MS, cancelRetryMs } = await import("./provider-runner.ts");

const label = "relayrunner-mock-2cpu-a1b2c3d4e5f6";
const scope = { kind: "repo" as const, repo: "acme/app" };
const job = {
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 9,
  repo: "acme/app",
  runId: 100,
  runAttempt: 1,
};
const queued = { jobId: 42, jobName: "build", workflow: "CI", installationId: 7, queuedAt: 1 };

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
    api.account.mockResolvedValue({
      provider: "mock",
      baseUrl: "https://m",
      key: "k",
      customer: "c",
    });
    api.cancelRunner.mockResolvedValue("cancelled");
    api.runnerUsage.mockResolvedValue({ status: "final", rate: "r", billed_seconds: 60 });
    takeover.mockReset().mockResolvedValue(true);
    env = {
      ...(await createTestEnv()),
      PROVIDER_TAKEOVER: { getByName: () => ({ start: takeover }) },
    } as unknown as Env;
    await recordRequest(createDb(env.DB), {
      requestId: "req_1",
      provider: "mock",
      ...job,
      label,
      cpus: 2,
      memoryGb: 4,
      maxRuntimeSeconds: 3600,
      customer: "c",
      state: "accepted",
      requestedAt: new Date(now),
    });
    state = memoryState();
    runner = new ProviderRunner(state.ctx as never, env);
    await runner.track({
      ...job,
      provider: "mock",
      requestId: "req_1",
      label,
      runnerId: 5,
      scope,
      rate: "r",
      acceptedAt: now,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const row = () => readRequest(createDb(env.DB), "req_1");
  const at = (ms: number) => vi.setSystemTime(ms);

  test("waits three minutes for the runner to take its job", () => {
    expect(state.alarm()).toBe(now + ONLINE_DEADLINE_MS);
  });

  test("a runner that takes its job and finishes has its usage read and saved", async () => {
    await runner.queued(queued);
    await runner.inProgress();
    expect(await row()).toMatchObject({ state: "online", jobId: 42 });

    at(now + 60_000);
    await runner.completed("success");
    expect(await row()).toMatchObject({ state: "ended" });
    expect(state.alarm()).toBe(now + 60_000 + 30_000);

    at(now + 90_000);
    await runner.alarm();
    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect((await row())?.usage).toMatchObject({ status: "final", billed_seconds: 60 });
    expect(state.alarm()).toBeNull();
  });

  test("cancels a runner that never comes online, and hands its job to a takeover", async () => {
    await runner.queued(queued);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
    expect(api.cancelRunner).toHaveBeenCalledWith(expect.anything(), "req_1", "not_online");
    expect(takeover).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 42, key: "mock", label, failed: expect.any(String) }),
    );
    expect(await row()).toMatchObject({ state: "cancelled", cancelReason: "not_online" });
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("a runner GitHub lists busy at the deadline counts as online", async () => {
    github.runnerBusy.mockResolvedValue(true);
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();

    expect(api.cancelRunner).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ state: "online" });
    expect(state.alarm()).toBeNull();
  });

  test("retries a cancel the provider doesn't confirm, with backoff", async () => {
    api.cancelRunner.mockResolvedValue(false);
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
    await runner.queued(queued);
    await runner.completed("cancelled");
    await runner.alarm();

    expect(api.cancelRunner).toHaveBeenCalledWith(expect.anything(), "req_1", "job_cancelled");
    expect(takeover).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ state: "cancelled", cancelReason: "job_cancelled" });
  });

  test("a start the provider never answered isn't settled by a 404 until it can no longer land", async () => {
    const unanswered = new ProviderRunner(memoryState().ctx as never, env);
    api.cancelRunner.mockResolvedValue("unknown");
    await unanswered.cancelUnanswered({ ...job, provider: "mock", requestId: "req_1", label });
    await unanswered.alarm();
    at(now + 11 * 60_000);
    await unanswered.alarm();
    expect(api.cancelRunner).toHaveBeenCalledTimes(2);
    expect((await row())?.cancelledAt).not.toBeNull();
  });

  test("a late webhook after the runner is done changes nothing", async () => {
    at(now + ONLINE_DEADLINE_MS);
    await runner.alarm();
    await runner.inProgress();
    expect(await row()).toMatchObject({ state: "cancelled" });
  });
});

describe("cancelRetryMs", () => {
  test("doubles from 30 s up to an hour", () => {
    expect([1, 2, 3, 20].map(cancelRetryMs)).toEqual([30_000, 60_000, 120_000, 3_600_000]);
  });
});

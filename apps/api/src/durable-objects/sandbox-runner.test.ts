import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { IDLE_LIMIT_MS } from "../routing/container-runner.ts";
import { FULL_RETRY_MS, FULL_WAIT_MS } from "../routing/modal-runner.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  token: vi.fn(async () => "ghs_test"),
  mint: vi.fn(),
  getJson: vi.fn(),
  deleteRunner: vi.fn(async () => undefined),
  runnerBusy: vi.fn(),
}));
const provider = vi.hoisted(() => ({
  account: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  stop: vi.fn(async () => undefined),
}));
vi.mock("../github/github-app.ts", () => ({ appInstallationToken: github.token }));
vi.mock("../github/github-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-api.ts")>()),
  getJson: github.getJson,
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
vi.mock("../sandboxes/index.ts", () => ({ sandboxAdapter: () => provider }));

const { SandboxRunner } = await import("./sandbox-runner.ts");

const label = "relayrunner-modal-4cpu-a1b2c3d4e5f6";
const work = {
  provider: "modal" as const,
  label,
  labels: [label],
  cpus: 4,
  jobId: 42,
  jobName: "build",
  workflow: "CI",
  installationId: 7,
  workspaceId: "w1",
  repo: "acme/app",
  repositoryId: 9,
  runId: 100,
  runAttempt: 1,
  queuedAt: 1,
};
const scope = { kind: "repo", repo: "acme/app" };

// The run that queued the job, as GitHub's runs API answers it.
function runFrom(event: string, branch: string, from = "acme/app") {
  github.getJson.mockImplementation(async (_token: string, path: string) =>
    path.endsWith("/actions/runs/100")
      ? {
          event,
          head_branch: branch,
          head_repository: { full_name: from },
          repository: { full_name: "acme/app" },
        }
      : { default_branch: "main" },
  );
}

describe("SandboxRunner", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let runner: InstanceType<typeof SandboxRunner>;
  const takeover = vi.fn();
  const releaseSandbox = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fn of [...Object.values(github), ...Object.values(provider)]) fn.mockReset();
    takeover.mockReset();
    releaseSandbox.mockReset().mockResolvedValue(undefined);
    github.token.mockResolvedValue("ghs_test");
    github.mint.mockResolvedValue({ scope, jit: { runnerId: 5, encodedJitConfig: "jit" } });
    provider.account.mockResolvedValue({ credentials: {} });
    provider.start.mockResolvedValue({ ok: true, sandboxId: "sb-1" });
    runFrom("push", "main");
    env = {
      ...(await createTestEnv()),
      PROVIDER_TAKEOVER: { getByName: () => ({ start: takeover }) },
      ROUTER: { getByName: () => ({ releaseSandbox }) },
    } as unknown as Env;
    state = memoryState();
    runner = new SandboxRunner(state.ctx as never, env);
    await runner.start(work);
  });

  const spec = () => provider.start.mock.calls[0]![2];

  test("starts a sandbox of the size the Router chose, with a runner that takes only this job", async () => {
    await runner.alarm();

    expect(github.mint).toHaveBeenCalledWith(
      "ghs_test",
      "acme/app",
      { name: expect.any(String), labels: [label] },
      expect.anything(),
    );
    expect(spec()).toMatchObject({ jitConfig: "jit", cpus: 4, docker: true, repo: "acme/app" });
    expect(state.data.get("launched")).toMatchObject({ runnerId: 5, sandboxId: "sb-1" });
    expect(state.data.has("work")).toBe(false);
    expect(takeover).not.toHaveBeenCalled();
  });

  test("a redelivered queued webhook doesn't start a second sandbox", async () => {
    await runner.alarm();
    await runner.start(work);
    provider.status.mockResolvedValue({ ok: true, exitCode: null });
    github.runnerBusy.mockResolvedValue(true);
    await runner.alarm();

    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      "a push to the default branch writes the repo's cache",
      "push",
      "main",
      undefined,
      { save: true, branch: null },
    ],
    [
      "a push to another branch writes only that branch's cache",
      "push",
      "feature/x",
      undefined,
      { save: false, branch: "feature/x" },
    ],
    [
      "a pull request writes no cache",
      "pull_request",
      "main",
      undefined,
      { save: false, branch: null },
    ],
    ["a fork writes no cache", "push", "main", "fork/app", { save: false, branch: null }],
  ])("%s", async (_name, event, branch, from, cache) => {
    runFrom(event, branch, from);
    await runner.alarm();
    expect(spec().cache).toEqual(cache);
  });

  test("writes no cache when GitHub can't say what queued the job", async () => {
    github.getJson.mockRejectedValue(new Error("502"));
    await runner.alarm();
    expect(spec().cache).toEqual({ save: false, branch: null });
  });

  test("while the pool is full, drops the unused runner and tries again shortly", async () => {
    provider.start.mockResolvedValue({ ok: false, reason: "full", message: "5 of 5 running" });
    const before = Date.now();
    await runner.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
    expect(state.alarm()).toBeGreaterThanOrEqual(before + FULL_RETRY_MS);
    expect(state.data.get("work")).toMatchObject({ jobId: 42, firstTriedAt: expect.any(Number) });
    expect(takeover).not.toHaveBeenCalled();
    expect(releaseSandbox).not.toHaveBeenCalled();
  });

  test("hands the job to the next runner once the pool has stayed full too long", async () => {
    provider.start.mockResolvedValue({ ok: false, reason: "full", message: "5 of 5 running" });
    await state.ctx.storage.put("work", { ...work, firstTriedAt: Date.now() - FULL_WAIT_MS });
    await runner.alarm();

    expect(takeover).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 42, key: "modal", label, failed: "5 of 5 running" }),
    );
    expect(releaseSandbox).toHaveBeenCalledWith(label);
    expect(state.data.has("work")).toBe(false);
  });

  test("hands the job to the next runner when the provider refuses the start", async () => {
    const message = "The image has no GitHub runner at /home/runner/run.sh";
    provider.start.mockResolvedValue({ ok: false, reason: "error", message });
    await runner.alarm();

    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
    expect(takeover).toHaveBeenCalledWith(expect.objectContaining({ failed: message }));
    expect(releaseSandbox).toHaveBeenCalledWith(label);
  });

  test("hands the job to the next runner when the workspace's Modal isn't connected", async () => {
    provider.account.mockResolvedValue(null);
    await runner.alarm();

    expect(github.mint).not.toHaveBeenCalled();
    expect(takeover).toHaveBeenCalledWith(
      expect.objectContaining({ failed: "Modal isn't connected" }),
    );
  });

  test("once the sandbox exits, cleans up and frees the workspace's pool slot", async () => {
    await runner.alarm();
    provider.status.mockResolvedValue({ ok: true, exitCode: 0 });
    await runner.alarm();

    expect(state.data.has("launched")).toBe(false);
    expect(releaseSandbox).toHaveBeenCalledWith(label);
    expect(provider.stop).not.toHaveBeenCalled();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", scope, 5);
  });

  test("keeps watching while the job runs, even when the provider can't be reached", async () => {
    await runner.alarm();
    provider.status.mockRejectedValue(new Error("timeout"));
    github.runnerBusy.mockResolvedValue(true);
    await runner.alarm();

    expect(state.data.has("launched")).toBe(true);
    expect(releaseSandbox).not.toHaveBeenCalled();
  });

  describe("past the idle limit", () => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      await runner.alarm();
      provider.status.mockResolvedValue({ ok: true, exitCode: null });
      vi.setSystemTime(Date.now() + IDLE_LIMIT_MS + 60_000);
    });
    afterEach(() => vi.useRealTimers());

    test("keeps a running sandbox when GitHub can't say whether its runner is busy", async () => {
      github.runnerBusy.mockRejectedValue(new Error("502"));
      await runner.alarm();

      expect(provider.stop).not.toHaveBeenCalled();
      expect(github.deleteRunner).not.toHaveBeenCalled();
      expect(state.data.has("launched")).toBe(true);
    });

    test("stops a sandbox whose runner never got a job", async () => {
      github.runnerBusy.mockResolvedValue(false);
      await runner.alarm();

      expect(provider.stop).toHaveBeenCalledTimes(1);
      expect(state.data.has("launched")).toBe(false);
    });
  });
});

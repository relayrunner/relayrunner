import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({ mint: vi.fn(), jobStatus: vi.fn() }));
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: github.jobStatus,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: vi.fn(),
}));
const runner = vi.hoisted(() => ({ request: {} as unknown }));
vi.mock("../routing/repo-runner.ts", () => ({ mintRepoFirst: github.mint }));
vi.mock("../routing/runner-protocol.ts", () => ({
  decodeJitConfig: () => ({}),
  latestRunnerVersion: async () => "2.338.2",
  waitForJob: async () => runner.request,
  RunnerClient: class {
    openSession = async () => {};
    closeSession = async () => {};
    claim = async () => ({});
    complete = async () => {};
  },
}));

const { StrandedJob } = await import("./stranded-job.ts");

const work = {
  routeId: "abcdefabcdef",
  jobId: 42,
  installationId: 7,
  repo: "acme/app",
  reason: "orphaned" as const,
};
const minted = {
  jit: { encodedJitConfig: "jit", runnerId: 5 },
  scope: { kind: "repo", repo: "acme/app" },
};

describe("StrandedJob", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let stranded: InstanceType<typeof StrandedJob>;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    github.mint.mockReset().mockResolvedValue(minted);
    github.jobStatus.mockReset().mockResolvedValue("queued");
    runner.request = {};
    env = await createTestEnv();
    state = memoryState();
    stranded = new StrandedJob(state.ctx as never, env);
  });

  // Fires the alarm while one is set, as the runtime would, and returns how often it did.
  async function run() {
    let fired = 0;
    while (state.alarm() !== null && fired < 10) {
      await state.ctx.storage.deleteAlarm();
      await stranded.alarm();
      fired++;
    }
    return fired;
  }

  test("tries again later when GitHub fails, until the job is ended", async () => {
    github.mint.mockRejectedValueOnce(new Error("GitHub 502"));
    await stranded.start(work);
    await stranded.alarm();
    expect(state.alarm()).toBeGreaterThan(Date.now() + 30_000);
    expect(await stranded.start(work)).toBe(false);
    expect(await run()).toBe(1);
    expect(github.mint).toHaveBeenCalledTimes(2);
    expect(await stranded.start(work)).toBe(false);
  });

  test("gives up after three tries that GitHub offers no job", async () => {
    runner.request = null;
    await stranded.start(work);
    expect(await run()).toBe(3);
    expect(github.mint).toHaveBeenCalledTimes(3);
  });

  test("leaves a job GitHub no longer has queued", async () => {
    github.jobStatus.mockResolvedValue("completed");
    await stranded.start(work);
    expect(await run()).toBe(1);
  });

  test("tries again under another runner name after a reset mid-try", async () => {
    // The first try never returns: the object is reset while it talks to GitHub.
    github.mint.mockImplementationOnce(() => new Promise(() => {}));
    await stranded.start(work);
    void stranded.alarm();
    await vi.waitFor(() => expect(github.mint).toHaveBeenCalledTimes(1));
    await new StrandedJob(state.ctx as never, env).alarm();
    const names = github.mint.mock.calls.map((call) => call[2].name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  test("counts tries cut off by a reset, so it always stops", async () => {
    github.mint.mockImplementation(() => new Promise(() => {}));
    await stranded.start(work);
    for (let tries = 1; tries <= 3; tries++) {
      void stranded.alarm();
      await vi.waitFor(() => expect(github.mint).toHaveBeenCalledTimes(tries));
    }
    await stranded.alarm();
    expect(github.mint).toHaveBeenCalledTimes(3);
  });

  test("tries once for a job the Router tries again itself", async () => {
    github.mint.mockRejectedValue(new Error("GitHub 502"));
    await stranded.start({ ...work, reason: "not_started", label: "rr-runner-0a1b2c3d" });
    expect(await run()).toBe(1);
  });

  test("tries a paused runner's job again", async () => {
    github.mint.mockRejectedValueOnce(new Error("GitHub 502"));
    await stranded.start({ ...work, reason: "paused", label: "rr-runner-0a1b2c3d" });
    expect(await run()).toBe(2);
  });
});

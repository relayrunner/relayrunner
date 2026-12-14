import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  mint: vi.fn(),
  token: vi.fn(async () => "ghs_test"),
  scope: vi.fn(async () => ({ kind: "repo", repo: "acme/app" })),
  jobStatus: vi.fn(),
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobState: async (...args: unknown[]) => {
    const status = await github.jobStatus(...args);
    return status
      ? { status, conclusion: null, runnerName: null, startedAt: null, completedAt: null }
      : null;
  },
}));
vi.mock("../github/workspace-token.ts", () => ({ workspaceInstallationToken: github.token }));
vi.mock("../github/installations.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/installations.ts")>()),
  installationRunnerScope: github.scope,
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: github.mint,
}));

const { PickRunner, holdsForRateLimit } = await import("./pick-runner.ts");

const work = {
  jobId: 42,
  installationId: 7,
  repo: "acme/app",
  workspaceId: "w1",
  queuedAt: Date.now(),
};

const limited = (retryAfter?: number) =>
  new GitHubRateLimitError("API rate limit exceeded for installation ID 7", undefined, retryAfter);

describe("PickRunner", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let pick: InstanceType<typeof PickRunner>;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const fn of Object.values(github)) fn.mockReset();
    github.token.mockResolvedValue("ghs_test");
    github.scope.mockResolvedValue({ kind: "repo", repo: "acme/app" });
    env = await createTestEnv();
    state = memoryState();
    pick = new PickRunner(state.ctx as never, env);
    await pick.start(work);
  });

  test("holds a rate-limited pick for GitHub's reset without spending an attempt", async () => {
    github.mint.mockRejectedValueOnce(limited(600));

    const before = Date.now();
    await pick.alarm();

    expect(state.data.get("work")).toEqual(work);
    expect(state.data.get("attempt")).toBe(1);
    expect(state.data.get("rateLimitHolds")).toBe(1);
    const alarm = state.alarm()!;
    expect(alarm).toBeGreaterThanOrEqual(before + 600_000);
    expect(alarm).toBeLessThan(before + 631_000);
  });

  test("wears an attempt once the pick has been held its fill", async () => {
    await state.ctx.storage.put("rateLimitHolds", 3);
    github.jobStatus.mockResolvedValueOnce("queued");
    github.mint.mockRejectedValueOnce(limited(600));

    await pick.alarm();

    expect(state.data.get("rateLimitHolds")).toBe(3);
    expect(state.data.get("attempt")).toBe(2);
    expect(state.data.get("work")).toEqual(work);
  });

  test("checks the job is still queued after a hold before registering a runner", async () => {
    github.mint.mockRejectedValueOnce(limited(600));
    await pick.alarm();
    github.jobStatus.mockResolvedValueOnce("completed");

    await pick.alarm();

    expect(github.jobStatus).toHaveBeenCalledTimes(1);
    expect(github.mint).toHaveBeenCalledTimes(1);
    expect(state.data.get("work")).toBeUndefined();
  });

  test("a rescue of a job GitHub no longer has queued settles it, so later sweeps skip it", async () => {
    // The first runner is done, and our row still says queued (its later webhooks never came),
    // but GitHub has no queued job.
    await state.ctx.storage.delete("work");
    expect(await pick.rescue(work)).toBe("rescued");
    github.jobStatus.mockResolvedValueOnce(null);
    await pick.alarm();

    expect(github.mint).not.toHaveBeenCalled();
    expect(await pick.rescue(work)).toBe("settled");
    expect(state.data.get("work")).toBeUndefined();
  });
});

describe("holdsForRateLimit", () => {
  test("holds only before the runner claims the job", () => {
    for (const stage of [
      "token",
      "status",
      "register",
      "runner_version",
      "session",
      "wait",
    ] as const)
      expect(holdsForRateLimit(stage)).toBe(true);
    expect(holdsForRateLimit("claim")).toBe(false);
    expect(holdsForRateLimit("answer")).toBe(false);
  });
});

import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { STRANDED_MESSAGES } from "../routing/stranded-jobs.ts";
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
const runner = vi.hoisted(() => ({ request: {} as unknown, complete: vi.fn() }));
vi.mock("../routing/repo-runner.ts", () => ({ mintRepoFirst: github.mint }));
vi.mock("../routing/runner-protocol.ts", () => ({
  decodeJitConfig: () => ({}),
  latestRunnerVersion: async () => "2.338.2",
  waitForJob: async () => runner.request,
  RunnerClient: class {
    openSession = async () => {};
    closeSession = async () => {};
    claim = async () => ({});
    complete = runner.complete;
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
    runner.complete.mockReset();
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

  describe("the message a job ends with", () => {
    type JobRow = typeof schema.workflowJob.$inferInsert;
    // Stores the job being ended and another in its run, then says what the job was told.
    async function told(
      other: Partial<JobRow>,
      reason: "not_routable" | "orphaned" | "no_machine",
    ) {
      const db = createDb(env.DB);
      await db.insert(schema.githubInstallation).values({
        id: work.installationId,
        accountId: 1,
        accountLogin: "acme",
        accountType: "Organization",
        repositorySelection: "all",
      });
      const row: JobRow = {
        id: work.jobId,
        installationId: work.installationId,
        repositoryId: 100,
        repositoryFullName: work.repo,
        runId: 9,
        runAttempt: 1,
        kind: "job",
        name: "test",
        labels: [`rr-${work.routeId}`],
        headSha: "0".repeat(40),
        status: "queued",
        githubCreatedAt: new Date(),
      };
      await db.insert(schema.workflowJob).values([row, { ...row, id: 43, ...other }]);
      await stranded.start({ ...work, reason });
      await run();
      expect(runner.complete).toHaveBeenCalledOnce();
      return runner.complete.mock.calls[0]![2].error;
    }

    test.each(["not_routable", "orphaned"] as const)(
      "names the shared relay when another job of the run is on its label (%s)",
      async (reason) => {
        expect(await told({ status: "in_progress" }, reason)).toBe(STRANDED_MESSAGES.shared_relay);
      },
    );

    test.each<[string, Partial<JobRow>]>([
      ["was skipped", { status: "completed", conclusion: "skipped" }],
      ["is from another attempt", { runAttempt: 2 }],
      ["is from another run", { runId: 10 }],
      ["has its own relay", { labels: ["rr-0123456789ab"] }],
    ])("keeps the reason when the other job %s", async (_, other) => {
      expect(await told(other, "not_routable")).toBe(STRANDED_MESSAGES.not_routable);
    });

    test("keeps a reason that sharing a relay doesn't explain", async () => {
      expect(await told({}, "no_machine")).toBe(STRANDED_MESSAGES.no_machine);
    });
  });
});

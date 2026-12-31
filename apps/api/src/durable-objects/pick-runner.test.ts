import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createDb, schema } from "../db/index.ts";
import { createTestEnv } from "../testing.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { memoryState } from "./test-state.ts";
import { overloadedD1 } from "../testing-d1.ts";
import { missedRelay } from "../routing/retries.ts";

const github = vi.hoisted(() => ({
  mint: vi.fn(),
  token: vi.fn(async () => "ghs_test"),
  scope: vi.fn(async () => ({ kind: "repo", repo: "acme/app" })),
  jobStatus: vi.fn(),
}));
// A runner that GitHub hands one relay job.
const runner = vi.hoisted(() => ({ claim: vi.fn(), complete: vi.fn() }));
vi.mock("../routing/runner-protocol.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/runner-protocol.ts")>()),
  latestRunnerVersion: async () => "2.330.0",
  decodeJitConfig: () => ({}),
  RunnerClient: class {
    claim = runner.claim;
    complete = runner.complete;
    openSession = async () => {};
    closeSession = async () => {};
    poll = async () => ({ runner_request_id: "1" });
  },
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
const createCheckRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  createCheckRun,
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

const { MAX_ATTEMPTS } = await import("../routing/pick-attempts.ts");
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
    expect(await pick.pickState()).toEqual({ state: "idle", runners: 1 });
    expect(await pick.rescue(work)).toBe("rescued");
    expect(await pick.pickState()).toEqual({ state: "scheduled", runners: 2 });
    github.jobStatus.mockResolvedValueOnce(null);
    await pick.alarm();

    expect(github.mint).not.toHaveBeenCalled();
    expect(await pick.rescue(work)).toBe("settled");
    expect(await pick.pickState()).toEqual({ state: "settled", runners: 2 });
    expect(state.data.get("work")).toBeUndefined();
  });

  test("a job that used up its attempts gets one more runner from each sweep while it's queued", async () => {
    await state.ctx.storage.delete("work");
    await state.ctx.storage.put("attempt", MAX_ATTEMPTS);
    github.mint.mockResolvedValue({
      jit: { runnerId: 1, encodedJitConfig: "", labels: [] },
      scope: { kind: "repo", repo: "acme/app" },
    });
    // The runner is offered a job but doesn't get it, so its own job is still waiting.
    runner.claim.mockResolvedValue(null);
    github.jobStatus.mockResolvedValue("queued");

    for (const attempt of [MAX_ATTEMPTS + 1, MAX_ATTEMPTS + 2]) {
      expect(await pick.rescue(work)).toBe("rescued");
      await pick.alarm();
      expect(state.data.get("attempt")).toBe(attempt);
      // No replacement of its own: the next sweep starts one.
      expect(state.data.get("work")).toBeUndefined();
    }
    expect(github.mint).toHaveBeenCalledTimes(2);

    github.jobStatus.mockResolvedValue("completed");
    expect(await pick.rescue(work)).toBe("rescued");
    await pick.alarm();
    expect(github.mint).toHaveBeenCalledTimes(2);
    expect(await pick.rescue(work)).toBe("settled");
  });

  // The first runner says so, or the sweep's when the first was cut off before it could.
  test.each([1, MAX_ATTEMPTS + 1])(
    "a blocked job isn't rescued after runner %i",
    async (attempt) => {
      await state.ctx.storage.put("attempt", attempt);
      github.jobStatus.mockResolvedValue("queued");
      const db = createDb(env.DB);
      await db.insert(schema.githubInstallation).values({
        id: 7,
        accountId: 7,
        accountLogin: "acme",
        accountType: "Organization",
      });
      await db.insert(schema.githubRepository).values({
        id: 70,
        installationId: 7,
        fullName: "acme/app",
        private: false,
        githubStateAt: new Date(),
      });
      // GitHub refuses the repo, and the org's Default group leaves public repos out.
      const org = { kind: "org", org: "acme" };
      github.mint.mockImplementation(async (_token, _repo, _runner, options) => {
        await options.beforeFallback(org);
        throw new Error("the fallback should have stopped");
      });
      vi.stubGlobal("fetch", async () =>
        Response.json({
          id: 1,
          name: "Default",
          visibility: "all",
          allows_public_repositories: false,
        }),
      );
      try {
        await pick.alarm();
      } finally {
        vi.unstubAllGlobals();
      }

      expect(github.mint).toHaveBeenCalledTimes(1);
      expect(state.data.get("work")).toBeUndefined();
      expect(await pick.rescue(work)).toBe("blocked");
      expect(state.data.get("work")).toBeUndefined();
    },
  );
});

describe("a claimed relay while D1 is overloaded", () => {
  const { setTimeout: realSetTimeout } = globalThis;
  const realPause = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));
  const route = vi.fn();
  let env: Env;
  let pick: InstanceType<typeof PickRunner>;
  let endsAt: number;

  // The relay's job as the runner protocol sends it, with `auto` for its runner.
  const dictionary = (values: Record<string, unknown>) => ({
    t: 2,
    d: Object.entries(values).map(([k, v]) => ({ k, v })),
  });
  const contextData = {
    github: dictionary({
      repository: "acme/app",
      run_id: "9001",
      run_attempt: "1",
      workflow: "CI",
      workflow_ref: "acme/app/.github/workflows/ci.yml@refs/heads/main",
      sha: "a".repeat(40),
    }),
    inputs: dictionary({ github: "auto" }),
  };
  const lintStep = {
    type: "action",
    reference: { type: "repository", name: "relayrunner/actions", path: "checks/lint" },
    inputs: { type: 2, map: [{ Key: "tools", Value: "oxlint" }] },
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fn of [...Object.values(github), ...Object.values(runner), route]) fn.mockReset();
    createCheckRun.mockClear();
    github.token.mockResolvedValue("ghs_test");
    github.scope.mockResolvedValue({ kind: "repo", repo: "acme/app" });
    github.mint.mockResolvedValue({
      jit: { runnerId: 9, encodedJitConfig: "", labels: ["relayrunner"] },
      scope: { kind: "repo", repo: "acme/app" },
    });
    route.mockResolvedValue({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [],
      notInOrder: [],
    });

    env = await createTestEnv();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (70, 7, 'acme/app', true, ?1, ?1, ?1)",
    ])
      await env.DB.prepare(sql).bind(Date.now()).run();
    endsAt = 0;
    pick = new PickRunner(
      memoryState().ctx as never,
      {
        ...env,
        DB: overloadedD1(env.DB, () => endsAt),
        ROUTER: { getByName: () => ({ route }) },
      } as never,
    );
    await pick.start(work);
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  // The overload starts once the runner has the job.
  async function run(outageMs: number, steps: unknown[] = []) {
    await start(outageMs, { steps })();
  }

  // The same, to look at it midway: the runner waits `waitMs` for its job, and the result finishes it.
  function start(
    outageMs: number,
    { steps = [] as unknown[], waitMs = 0, context = {} as Record<string, unknown> } = {},
  ) {
    runner.claim.mockImplementation(async () => {
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      endsAt = Date.now() + outageMs;
      return {
        message: {
          jobId: "job-1",
          jobDisplayName: "relay-test / RelayRunner",
          plan: { planId: "plan-1" },
          steps,
          contextData: { ...contextData, ...context },
        },
      };
    });
    const alarm = pick.alarm();
    return async () => {
      let ended = false;
      void alarm.finally(() => (ended = true)).catch(() => {});
      // Postgres answers in real time, and only then does the next wait start.
      while (!ended) {
        await vi.runAllTimersAsync();
        await realPause(5);
      }
      await alarm;
    };
  }

  test("waits out a short one, and routes the job once", async () => {
    await run(20_000);
    expect(route).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "succeeded", {
      outputs: { runner: "ubuntu-latest" },
    });
  });

  test("saves the decision once one that starts after the answer ends", async () => {
    runner.complete.mockImplementation(async () => void (endsAt = Date.now() + 5_000));
    await run(0);
    const { results } = await env.DB.prepare(
      "select run_id, pick_job_id, runner from route_decision",
    ).all();
    expect(results).toEqual([{ run_id: 9001, pick_job_id: "job-1", runner: "ubuntu-latest" }]);
    // Nothing for Workers Issues to alert on.
    expect(console.error).not.toHaveBeenCalled();
  });

  test("gives up on the decision when it lasts, with the job still answered once", async () => {
    runner.complete.mockImplementation(async () => void (endsAt = Date.now() + 20 * 60_000));
    const claimedAt = Date.now();
    await run(0);
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(Date.now() - claimedAt).toBeLessThan(2 * 60_000);
    const { results } = await env.DB.prepare("select id from route_decision").all();
    expect(results).toEqual([]);
  });

  test("ends the job with the reason after a long one", async () => {
    await run(20 * 60_000);
    expect(route).not.toHaveBeenCalled();
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("Re-run the failed jobs to try again"),
    });
    // A re-run couldn't clear it: only a recorded decision says there is one.
    expect(createCheckRun).not.toHaveBeenCalled();
  });

  test("answers within the 10 minutes GitHub gives a claimed job", async () => {
    let answeredAt = Infinity;
    runner.complete.mockImplementation(async () => void (answeredAt = Date.now()));
    const claimedAt = Date.now();
    await run(60 * 60_000);
    expect(answeredAt - claimedAt).toBeLessThan(9 * 60_000);
  });

  test("still counts as running while it waits, so the sweep leaves its runner alone", async () => {
    const finish = start(20 * 60_000, { waitMs: 4 * 60_000 });
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(await pick.active()).toBe(true);
    await finish();
  });

  test("ends a check that couldn't run", async () => {
    // No LintRunner to run it, as when its object is reset.
    await run(0, [lintStep]);
    expect(route).not.toHaveBeenCalled();
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("couldn't run this check"),
    });
  });

  describe("telling a native check from a relay", () => {
    const titleStep = {
      type: "action",
      reference: { type: "repository", name: "relayrunner/actions", path: "checks/pr-title" },
    };
    // The runner was made for job 42, and GitHub gave it job 77.
    const claimed = (title: string) => ({
      job: dictionary({ check_run_id: "77" }),
      github: dictionary({
        repository: "acme/app",
        run_id: "9001",
        run_attempt: "1",
        sha: "a".repeat(40),
        event: dictionary({ pull_request: dictionary({ title }) }),
      }),
    });
    const noted = async () =>
      (await env.DB.prepare("select job_id from native_check_job").all()).results;

    test.each([
      ["passed", "feat: add checks", "succeeded"],
      ["failed", "Add checks", "failed"],
    ])("notes the job it claimed when the check %s", async (_, title, result) => {
      await start(0, { steps: [titleStep], context: claimed(title) })();
      expect(runner.complete.mock.calls.map(([, conclusion]) => conclusion)).toEqual([result]);
      expect(await noted()).toEqual([{ job_id: 77 }]);
    });

    test("notes it once an overload ends", async () => {
      await start(10_000, { steps: [titleStep], context: claimed("feat: add checks") })();
      expect(await noted()).toEqual([{ job_id: 77 }]);
    });

    test("notes nothing for a relay, or for a check whose job it can't tell", async () => {
      await start(0, { context: { job: dictionary({ check_run_id: "77" }) } })();
      expect(await noted()).toEqual([]);
      await pick.rescue(work);
      github.jobStatus.mockResolvedValue("queued");
      await start(0, { steps: [titleStep] })();
      expect(runner.complete).toHaveBeenCalledTimes(2);
      expect(await noted()).toEqual([]);
    });

    test("a check it answered doesn't hide the run's relay from a re-run", async () => {
      const job = (id: number, name: string) =>
        env.DB.prepare(
          "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at) values (?2, 7, 70, 'acme/app', 9001, 1, ?3, 'pick', 'queued', '[\"relayrunner\"]', 'abc', ?1, ?1, ?1)",
        ).bind(Date.now(), id, name);
      await env.DB.batch([job(42, "relay-test / RelayRunner"), job(77, "pr-title")]);
      await run(0);
      await pick.rescue(work);
      github.jobStatus.mockResolvedValue("queued");
      await start(0, { steps: [titleStep], context: claimed("feat: add checks") })();
      expect(runner.complete).toHaveBeenCalledTimes(2);
      await env.DB.prepare(
        "update workflow_job set status = 'completed', conclusion = 'success'",
      ).run();
      const relay = () => missedRelay(createDb(env.DB), 70, 9001, 1, "ubuntu-latest");
      expect(await relay()).toMatchObject({ id: 42 });
      // Without its mark, the check could be a relay whose decision was lost.
      await env.DB.prepare("delete from native_check_job").run();
      expect(await relay()).toBeNull();
    });
  });

  // The Router's object can't be reached for `ms` once the runner has the job.
  function unreachableRouter(ms: number) {
    const decision = { runner: "ubuntu-latest", step: "github", skipped: [], notInOrder: [] };
    route.mockImplementation(async () => {
      if (Date.now() < endsAt + ms) throw new Error("internal error; reference = abc123");
      return decision;
    });
  }

  test("asks again, as the same question, while the Router can't be reached", async () => {
    unreachableRouter(5 * 60_000);
    await run(0);
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "succeeded", {
      outputs: { runner: "ubuntu-latest" },
    });
    expect(route.mock.calls.length).toBeGreaterThan(2);
    expect(new Set(route.mock.calls.map(([job]) => job.routeId)).size).toBe(1);
    // Nothing for Workers Issues to alert on.
    expect(console.error).not.toHaveBeenCalled();
  });

  test("ends the job in time when the Router stays unreachable", async () => {
    unreachableRouter(Infinity);
    let answeredAt = Infinity;
    runner.complete.mockImplementation(async () => void (answeredAt = Date.now()));
    const claimedAt = Date.now();
    await run(0);
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", expect.anything());
    expect(answeredAt - claimedAt).toBeLessThan(9 * 60_000);
  });

  test("ends the job at once when the Router fails for another reason", async () => {
    route.mockRejectedValue(new Error("x is not a function"));
    await run(0);
    expect(route).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", expect.anything());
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

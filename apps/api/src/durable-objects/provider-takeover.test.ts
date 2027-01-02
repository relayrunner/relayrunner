import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { memoryState } from "./test-state.ts";
import { createDb } from "../db/index.ts";
import { recordNativeCheckJob } from "../routing/native-check-jobs.ts";
import { missedRelay, senderOf } from "../routing/retries.ts";

const github = vi.hoisted(() => ({
  workflowJobRunner: vi.fn(),
  runAttemptStatus: vi.fn(),
  rerunJob: vi.fn(),
  currentRunAttempt: vi.fn(),
  runAttemptTriggeringActor: vi.fn(),
  rerunFailedJobs: vi.fn(),
  attemptJobs: vi.fn(),
  deleteRunner: vi.fn(),
}));
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  runAttemptTriggeringActor: github.runAttemptTriggeringActor,
  workflowJobRunner: github.workflowJobRunner,
  runAttemptStatus: github.runAttemptStatus,
  rerunJob: github.rerunJob,
  currentRunAttempt: github.currentRunAttempt,
  rerunFailedJobs: github.rerunFailedJobs,
  attemptJobs: github.attemptJobs,
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: github.deleteRunner,
}));
const runner = vi.hoisted(() => ({
  request: {} as unknown,
  complete: vi.fn(),
  message: {} as Record<string, unknown>,
}));
vi.mock("../routing/repo-runner.ts", () => ({
  mintRepoFirst: vi.fn(async () => ({
    jit: { encodedJitConfig: "jit", runnerId: 5 },
    scope: { kind: "repo", repo: "acme/app" },
  })),
}));
vi.mock("../routing/runner-protocol.ts", () => ({
  decodeJitConfig: () => ({}),
  latestRunnerVersion: async () => "2.338.2",
  waitForJob: async () => runner.request,
  RunnerClient: class {
    openSession = async () => {};
    closeSession = async () => {};
    claim = async () => ({ message: runner.message });
    complete = runner.complete;
  },
}));

const { ProviderTakeover } = await import("./provider-takeover.ts");
const { mintRepoFirst } = await import("../routing/repo-runner.ts");

const work = {
  jobId: 42,
  jobName: "test",
  workflow: "CI",
  installationId: 7,
  workspaceId: "w1",
  repo: "acme/app",
  repositoryId: 1,
  runId: 9,
  runAttempt: 1,
  key: "groundbox" as const,
  label: "groundbox-2vcpu",
  queuedAt: Date.now(),
};

describe("ProviderTakeover", () => {
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let takeover: InstanceType<typeof ProviderTakeover>;
  const providerMissed = vi.fn();
  const providerPicked = vi.fn();
  const providerSeen = vi.fn();
  const providerStillMissing = vi.fn();
  const staysInLine = vi.fn();
  const startTakeover = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const fn of [
      ...Object.values(github),
      runner.complete,
      providerMissed,
      providerPicked,
      providerSeen,
      providerStillMissing,
      staysInLine,
      startTakeover,
    ])
      fn.mockReset();
    vi.mocked(mintRepoFirst).mockClear();
    runner.request = {};
    runner.message = {};
    providerSeen.mockResolvedValue(false);
    providerStillMissing.mockResolvedValue(false);
    staysInLine.mockResolvedValue(false);
    github.currentRunAttempt.mockResolvedValue(1);
    github.runAttemptTriggeringActor.mockResolvedValue({ id: 1, login: "atticoos" });
    const testEnv = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      // The run's relay, which ran before any job here queued, and where it sent the job.
      "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at) values (41, 7, 1, 'acme/app', 9, 1, 'relay', 'pick', 'completed', '[\"relayrunner\"]', 'abc', ?1 - 86400000, ?1, ?1)",
      "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) values ('w1', 1, 9, 1, 'relay-a', 'groundbox', 'groundbox-2vcpu', '[]', '[]', '[]', '[]', '{}', ?1)",
    ])
      await testEnv.DB.prepare(sql).bind(now).run();
    const groups = new Map<string, InstanceType<typeof ProviderTakeover>>();
    env = {
      ...testEnv,
      ROUTER: {
        getByName: () => ({
          providerMissed,
          providerPicked,
          providerSeen,
          providerStillMissing,
          staysInLine,
        }),
      },
      PROVIDER_TAKEOVER: {
        getByName: (name: string) => {
          if (!name.startsWith("failed:")) return { start: (w: unknown) => startTakeover(name, w) };
          if (!groups.has(name))
            groups.set(name, new ProviderTakeover(memoryState().ctx as never, env));
          return groups.get(name);
        },
      },
    } as unknown as Env;
    state = memoryState();
    takeover = new ProviderTakeover(state.ctx as never, env);
  });

  test("waits a minute after the job queued, and only once per job", async () => {
    expect(await takeover.start(work)).toBe(true);
    expect(state.alarm()).toBe(work.queuedAt + 60_000);
    expect(await takeover.start(work)).toBe(false);
  });

  test("a job a provider runner picked up clears the provider for the repo", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "in_progress", runnerName: "gbx-1" });
    await takeover.alarm();
    expect(providerPicked).toHaveBeenCalledWith("groundbox", 1, work.queuedAt);
    expect(runner.complete).not.toHaveBeenCalled();
  });

  test("a job still queued is ended, the provider skipped for the repo, and the relay re-run", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("Groundbox didn't pick up this job within a minute"),
    });
    expect(providerMissed).toHaveBeenCalledWith("groundbox", 1, false, work.queuedAt);
    expect(state.data.get("phase")).toBe("rerun");

    // GitHub refuses a re-run while the run is still going.
    github.runAttemptStatus.mockResolvedValue("in_progress");
    await takeover.alarm();
    expect(github.rerunJob).not.toHaveBeenCalled();

    github.runAttemptStatus.mockResolvedValue("completed");
    github.rerunJob.mockResolvedValue(null);
    await takeover.alarm();
    expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 41);
    const retry = await env.DB.prepare("select kind, runner, status from job_retry").first();
    expect(retry).toEqual({ kind: "provider_missed", runner: "other", status: "requested" });
  });

  test("waits for a competing attempt to appear after GitHub refuses a relay re-run", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    github.runAttemptStatus.mockResolvedValue("completed");
    github.rerunJob.mockResolvedValue("403: The workflow run is already running");
    await takeover.alarm();
    expect(await env.DB.prepare("select status from job_retry").first()).toEqual({
      status: "failed",
    });
    await state.ctx.storage.deleteAlarm();
    await takeover.alarm();
    expect(state.alarm()).not.toBeNull();
    github.currentRunAttempt.mockResolvedValue(2);
    await takeover.alarm();
    expect(state.data.get("work")).toMatchObject({ runAttempt: 2 });
    github.workflowJobRunner.mockResolvedValue({
      status: "completed",
      runnerName: "relayrunner-move-42",
    });
    github.attemptJobs.mockResolvedValue([
      { id: 60, run_attempt: 2, name: "test", runner_name: "new" },
    ]);
    await takeover.alarm();
    expect(github.rerunJob).toHaveBeenCalledOnce();
  });

  test("stops without an error when the run was deleted before its re-run", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const actual = await vi.importActual<typeof import("../github/actions-api.ts")>(
      "../github/actions-api.ts",
    );
    github.runAttemptStatus.mockImplementation(actual.runAttemptStatus);
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ message: "Not Found" }, { status: 404 }));
    try {
      await takeover.start({ ...work, mistaken: true });
      await state.ctx.storage.deleteAlarm();
      await takeover.alarm();
      expect(fetched).toHaveBeenCalledOnce();
      expect(state.alarm()).toBeNull();
      expect(github.rerunJob).not.toHaveBeenCalled();
      expect(logged).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
      logged.mockRestore();
    }
  });

  test("leaves a run that was cancelled after its job was ended", async () => {
    const actual = await vi.importActual<typeof import("../github/actions-api.ts")>(
      "../github/actions-api.ts",
    );
    github.runAttemptStatus.mockImplementation(actual.runAttemptStatus);
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ status: "completed", conclusion: "cancelled" }),
      );
    try {
      await takeover.start({
        ...work,
        key: "machine",
        moved: { reason: "no_machine", machineId: null },
      });
      await state.ctx.storage.deleteAlarm();
      await takeover.alarm();
      expect(fetched).toHaveBeenCalledOnce();
      expect(state.alarm()).toBeNull();
      expect(github.rerunJob).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });

  const addRelay = async (conclusion: string, runner: string | null) => {
    const now = Date.now();
    await env.DB.prepare("update workflow_job set conclusion = 'success' where id = 41").run();
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, conclusion, labels, head_sha, github_created_at, created_at, updated_at) values (43, 7, 1, 'acme/app', 9, 1, 'relay-2', 'pick', 'completed', ?2, '["relayrunner"]', 'abc', ?1 - 86400000, ?1, ?1)`,
    )
      .bind(now, conclusion)
      .run();
    await env.DB.prepare(
      `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) values ('w1', 1, 9, 1, 'relay-b', ?2, ?3, '[]', '[]', '[]', '[]', '{}', ?1)`,
    )
      .bind(now, runner && "checklane", runner)
      .run();
  };

  test("a refused leg of a matrix is ended with the reason, and the other legs aren't re-run", async () => {
    // One relay sent both legs to a label of their own.
    await env.DB.batch([
      env.DB.prepare(
        "update route_decision set pick_job_id = 'relay-a:0', step = 'balance', runner = 'relayrunner-mock-2cpu-0123456789ab'",
      ),
      env.DB.prepare(
        "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) select workspace_id, repository_id, run_id, run_attempt, 'relay-a:1', step, 'relayrunner-mock-2cpu-ba9876543210', skipped, not_in_order, machine, github, hosted, created_at from route_decision",
      ),
    ]);
    const label = "relayrunner-mock-2cpu-ba9876543210";
    await takeover.start({ ...work, key: "mock", label, failed: "the provider refused it" });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    const { error } = runner.complete.mock.lastCall![2];
    expect(error).toContain("the provider refused it");
    expect(error).toContain('Use "Re-run all jobs"');
    expect(state.data.get("phase")).toBe("takeover");
    expect(github.rerunJob).not.toHaveBeenCalled();
    expect(providerMissed).not.toHaveBeenCalled();
  });

  test("a test job of one Balance provider is ended with the reason, and its relay isn't re-run", async () => {
    await takeover.start({ ...work, key: "mock", failed: "the provider refused it", only: true });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete.mock.lastCall![2].error).toContain("the provider refused it");
    expect(state.data.get("phase")).toBe("takeover");
    expect(github.rerunJob).not.toHaveBeenCalled();
  });

  const endAndRerun = async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    github.runAttemptStatus.mockResolvedValue("completed");
    github.rerunJob.mockResolvedValue(null);
    await takeover.alarm();
  };

  describe.each([
    ["whose pick names it", true],
    ["whose pick doesn't name it", false],
  ])("a relay %s, beside another job that asked for relayrunner", (_, named) => {
    const LABEL = "groundbox-2vcpu";
    const relayFor = (runAttempt = 1) =>
      missedRelay(createDb(env.DB), 1, 9, runAttempt, LABEL).then((relay) => relay?.id ?? null);
    // A second pick job that succeeded with no decision: a native check, or a relay that lost its own.
    const addPickJob = (runAttempt = 1) =>
      env.DB.prepare(
        "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, conclusion, labels, head_sha, github_created_at, created_at, updated_at) select 43, installation_id, repository_id, repository_full_name, run_id, ?1, 'pr-title', kind, status, 'success', labels, head_sha, github_created_at, created_at, updated_at from workflow_job where id = 41",
      )
        .bind(runAttempt)
        .run();
    beforeEach(async () => {
      await env.DB.prepare("update workflow_job set conclusion = 'success' where id = 41").run();
      if (named)
        await env.DB.prepare(
          "insert into route_decision_relay (decision_id, job) select id, 'relay' from route_decision",
        ).run();
    });

    test("has the relay re-run when the other was a native check", async () => {
      await addPickJob();
      await recordNativeCheckJob(createDb(env.DB), 43);
      await endAndRerun();
      expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
        error: expect.stringContaining("is re-running the relay"),
      });
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 41);
    });

    test("finds the relay after only the check ran again", async () => {
      await addPickJob(2);
      await recordNativeCheckJob(createDb(env.DB), 43);
      expect(await relayFor(2)).toBe(41);
    });

    test("re-runs nothing when the other was a relay whose decision is missing", async () => {
      await addPickJob();
      expect(await relayFor()).toBeNull();
      await endAndRerun();
      expect(github.rerunJob).not.toHaveBeenCalled();
    });

    test("answers as before until the table of native checks is there", async () => {
      await env.DB.prepare("drop table native_check_job").run();
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(await relayFor()).toBe(41);
      await addPickJob();
      await recordNativeCheckJob(createDb(env.DB), 43);
      expect(await relayFor()).toBeNull();
      warned.mockRestore();
    });
  });

  describe("a run with two relays", () => {
    test("re-runs the one relay that routed, when the other found no runner", async () => {
      await addRelay("failure", null);
      await endAndRerun();
      expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 41);
    });

    test("re-runs neither when both routed jobs, since it can't tell which sent this one", async () => {
      await addRelay("success", "checklane-2vcpu");
      await endAndRerun();
      expect(github.rerunJob).not.toHaveBeenCalled();
    });

    // GitHub lists the relay and the job a re-run left alone under new ids and the new attempt.
    const leftAlone = (runAttempt: number) => {
      const runnerName = "relayrunner-move-42";
      github.workflowJobRunner.mockResolvedValue({ status: "completed", runnerName });
      github.attemptJobs.mockResolvedValue([
        { id: 60, run_attempt: runAttempt, name: "test", runner_name: runnerName },
        { id: 61, run_attempt: runAttempt, name: "relay", runner_name: "relayrunner-pick-41" },
      ]);
    };

    describe("whose picks name them", () => {
      const nameRelays = () =>
        env.DB.prepare(
          "insert into route_decision_relay (decision_id, job) select id, case pick_job_id when 'relay-a' then 'relay' else 'relay-2' end from route_decision",
        ).run();

      test("re-runs the one that sent the job to the provider", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await endAndRerun();
        expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
          error: expect.stringContaining("is re-running the relay"),
        });
        expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 41);
      });

      test("re-runs neither when both sent jobs to it", async () => {
        await addRelay("success", "groundbox-2vcpu");
        await nameRelays();
        await endAndRerun();
        expect(github.rerunJob).not.toHaveBeenCalled();
      });

      // The claimed job's message, with the jobs it needs and the runner each answered.
      const needing = (needs: Record<string, string>) => ({
        jobDisplayName: "test",
        contextData: {
          needs: {
            t: 2,
            d: Object.entries(needs).map(([k, runner]) => ({
              k,
              v: {
                t: 2,
                d: [
                  { k: "result", v: "success" },
                  { k: "outputs", v: { t: 2, d: [{ k: "runner", v: runner }] } },
                ],
              },
            })),
          },
        },
      });

      test("re-runs the one the job needs when both sent jobs to it", async () => {
        await addRelay("success", "groundbox-2vcpu");
        await nameRelays();
        runner.message = needing({ changes: "yes", "relay-2": "groundbox-2vcpu" });
        await endAndRerun();
        expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
          error: expect.stringContaining("is re-running the relay"),
        });
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 43);
      });

      describe("another of the jobs offered in its place", () => {
        const swapped = async (needs: Record<string, string>) => {
          await addRelay("success", "groundbox-2vcpu");
          await nameRelays();
          const { contextData } = needing(needs);
          const lintJob = offered(9, "lint");
          runner.message = {
            ...lintJob,
            contextData: { ...contextData, ...lintJob.contextData },
          };
          github.attemptJobs.mockResolvedValue([
            { id: 77, name: "lint", runner_name: "relayrunner-move-42", run_attempt: 1 },
          ]);
          github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
          await takeover.start(work);
          await takeover.alarm();
          return startTakeover.mock.calls[0]![1];
        };
        const lint = { ...work, jobId: 77, jobName: "lint" };

        test.each([
          ["before its own takeover looked", false],
          ["after its own takeover saw it had ended", true],
        ])("has its own relay re-run, told %s", async (_, looked) => {
          const told = await swapped({ "relay-2": "groundbox-2vcpu" });
          expect(told).toMatchObject({ jobId: 77, mistaken: true, relayId: 43 });

          const own = new ProviderTakeover(memoryState().ctx as never, env);
          await own.start(lint);
          const runnerName = "relayrunner-move-42";
          github.workflowJobRunner.mockResolvedValue({ status: "completed", runnerName });
          if (looked) await own.alarm();
          await own.start(told);
          github.runAttemptStatus.mockResolvedValue("completed");
          github.rerunJob.mockResolvedValue(null);
          await own.alarm();
          expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 43);
          expect(github.rerunFailedJobs).not.toHaveBeenCalled();
          const retry = await env.DB.prepare("select relay_job_id, runner from job_retry").first();
          expect(retry).toEqual({ relay_job_id: 43, runner: "other" });
        });

        test.each([
          ["needs both relays", { relay: "groundbox-2vcpu", "relay-2": "groundbox-2vcpu" }],
          ["names the label itself", {}],
        ])("is re-run by itself when it %s", async (_, needs) => {
          expect(await swapped(needs)).not.toHaveProperty("relayId");
        });
      });

      test("re-runs neither when the job needs both", async () => {
        await addRelay("success", "groundbox-2vcpu");
        await nameRelays();
        runner.message = needing({ relay: "groundbox-2vcpu", "relay-2": "groundbox-2vcpu" });
        await endAndRerun();
        expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
          error: expect.stringContaining('"Re-run all jobs"'),
        });
        expect(github.rerunJob).not.toHaveBeenCalled();
      });

      test("remembers it when the Router can't be told of the miss", async () => {
        await addRelay("success", "groundbox-2vcpu");
        await nameRelays();
        runner.message = needing({ "relay-2": "groundbox-2vcpu" });
        providerMissed.mockRejectedValueOnce(new Error("overloaded"));
        await takeover.start(work);
        github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
        await takeover.alarm();
        github.workflowJobRunner.mockResolvedValue({
          status: "completed",
          runnerName: "relayrunner-move-42",
        });
        await takeover.alarm();
        github.runAttemptStatus.mockResolvedValue("completed");
        github.rerunJob.mockResolvedValue(null);
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 43);
      });

      test("re-runs neither when the job needs both and only one shows its id", async () => {
        const label = "groundbox-2vcpu";
        await addRelay("success", label);
        await nameRelays();
        await env.DB.prepare(
          "update route_decision_relay set job = 'Pick A' where job = 'relay'",
        ).run();
        await env.DB.prepare("update workflow_job set name = 'Pick A' where id = 41").run();
        const needs = needing({ relay: label, "relay-2": label }).contextData;
        const sender = senderOf(needs, "test", label);
        expect(await missedRelay(createDb(env.DB), 1, 9, 1, label, sender)).toBeNull();
      });

      test.each([
        ["in a called workflow", "ci / relay", "relay-b", "ci / test", "relay", 41],
        ["for a matrix job", "ci / relay", "relay", "ci / test (a / b)", "relay", 41],
        ["beside one of the same id outside it", "relay", "ci / relay", "ci / test", "relay", 43],
        ["outside its workflow", "relay", "ci / Pick A", "ci / test", "relay", null],
        [
          "that calls a workflow of its own",
          "route-a / own",
          "route-b / own",
          "test",
          "route-b",
          43,
        ],
        ["whose id starts another's", "relay-e2e", "relay-e2e-changes", "test", "relay-e2e", 41],
        ["in a matrix, which has several", "relay (1)", "relay (2)", "test", "relay", null],
        ["with a name of its own", "Pick A", "Pick B", "test", "relay-a", null],
      ])("tells a relay %s", async (_, first, second, job, needs, expected) => {
        const label = "groundbox-2vcpu";
        await addRelay("success", label);
        await env.DB.batch([
          env.DB.prepare("update workflow_job set name = ?1 where id = 41").bind(
            `${first} / RelayRunner`,
          ),
          env.DB.prepare("update workflow_job set name = ?1 where id = 43").bind(
            `${second} / RelayRunner`,
          ),
          env.DB.prepare(
            "insert into route_decision_relay (decision_id, job) select id, case pick_job_id when 'relay-a' then ?1 else ?2 end from route_decision",
          ).bind(first, second),
        ]);
        const sender = senderOf(needing({ [needs]: label }).contextData, job, label);
        const relay = await missedRelay(createDb(env.DB), 1, 9, 1, label, sender);
        expect(relay?.id ?? null).toBe(expected);
      });

      test("follows each relay to its newest attempt", async () => {
        await addRelay("success", "checklane-2vcpu");
        // Attempt 2 re-ran only the first relay.
        await env.DB.batch([
          env.DB.prepare(
            "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, conclusion, labels, head_sha, github_created_at, created_at, updated_at) select 45, installation_id, repository_id, repository_full_name, run_id, 2, name, kind, status, conclusion, labels, head_sha, github_created_at, created_at, updated_at from workflow_job where id = 41",
          ),
          env.DB.prepare(
            "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, pick_job_id, step, runner, skipped, not_in_order, machine, github, hosted, created_at) select workspace_id, repository_id, run_id, 2, pick_job_id, 'jog', 'jog-2vcpu', skipped, not_in_order, machine, github, hosted, created_at from route_decision where pick_job_id = 'relay-a'",
          ),
        ]);
        await nameRelays();
        const db = createDb(env.DB);
        expect(await missedRelay(db, 1, 9, 2, "jog-2vcpu")).toMatchObject({ id: 45 });
        expect(await missedRelay(db, 1, 9, 2, "checklane-2vcpu")).toMatchObject({ id: 43 });
        expect(await missedRelay(db, 1, 9, 2, "groundbox-2vcpu")).toBeNull();
      });

      test("waits for its turn when the other relay's re-run took the attempt", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await env.DB.prepare(
          "insert into job_retry (workspace_id, repository_id, run_id, run_attempt, job_id, relay_job_id, kind, runner, status, created_at) values ('w1', 1, 9, 1, 50, 43, 'provider_missed', 'other', 'requested', ?1)",
        )
          .bind(Date.now())
          .run();
        github.currentRunAttempt.mockResolvedValue(2);
        await endAndRerun();
        expect(github.rerunJob).not.toHaveBeenCalled();
        leftAlone(2);
        await takeover.alarm();
        expect(github.runAttemptStatus).toHaveBeenLastCalledWith("ghs_test", "acme/app", 9, 2);
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 61);
      });

      test("checks again when GitHub can't find the job it ended", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await otherRetry("requested");
        github.currentRunAttempt.mockResolvedValue(2);
        await endAndRerun();
        leftAlone(2);
        github.workflowJobRunner.mockResolvedValueOnce(null);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await takeover.alarm();
        expect(github.rerunJob).not.toHaveBeenCalled();
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 61);
      });

      const otherRetry = (status: string, relayJobId = 43) =>
        env.DB.prepare(
          "insert into job_retry (workspace_id, repository_id, run_id, run_attempt, job_id, relay_job_id, kind, runner, status, triggered_by_id, triggered_by_login, created_at) values ('w1', 1, 9, 1, 50, ?2, 'provider_missed', 'other', ?3, 5, 'alice', ?1)",
        )
          .bind(Date.now(), relayJobId, status)
          .run();

      test.each([43, 41])(
        "takes over when GitHub refused relay %i's re-run",
        async (relayJobId) => {
          await addRelay("success", "checklane-2vcpu");
          await nameRelays();
          await otherRetry("failed", relayJobId);
          await endAndRerun();
          expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 41);
          const rows = await env.DB.prepare("select relay_job_id, status from job_retry").all();
          expect(rows.results).toEqual([{ relay_job_id: 41, status: "requested" }]);
        },
      );

      test("tries again when GitHub answers 5xx", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await takeover.start(work);
        github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
        await takeover.alarm();
        github.runAttemptStatus.mockResolvedValue("completed");
        github.rerunJob.mockResolvedValueOnce("502: Bad gateway").mockResolvedValue(null);
        await takeover.alarm();
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledTimes(2);
        const rows = await env.DB.prepare("select status from job_retry").all();
        expect(rows.results).toEqual([{ status: "requested" }]);
      });

      test("gets its turn after the third attempt, for whoever started the run", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await otherRetry("requested");
        github.currentRunAttempt.mockResolvedValue(3);
        github.runAttemptTriggeringActor.mockImplementation(async (...args: unknown[]) =>
          args[3] === 1 ? { id: 5, login: "alice" } : { id: 99, login: "app[bot]" },
        );
        await endAndRerun();
        leftAlone(3);
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 61);
        const row = await env.DB.prepare(
          "select triggered_by_login as login from job_retry where run_attempt = 3",
        ).first();
        expect(row).toEqual({ login: "alice" });
      });

      test("re-runs neither when a relay's pick wasn't kept", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        await env.DB.batch([
          env.DB.prepare(
            "delete from route_decision_relay where decision_id in (select id from route_decision where runner = 'checklane-2vcpu')",
          ),
          env.DB.prepare("delete from route_decision where runner = 'checklane-2vcpu'"),
        ]);
        await endAndRerun();
        expect(github.rerunJob).not.toHaveBeenCalled();
      });

      test("leaves a job the other attempt ran again", async () => {
        await addRelay("success", "checklane-2vcpu");
        await nameRelays();
        github.currentRunAttempt.mockResolvedValue(2);
        github.attemptJobs.mockResolvedValue([{ id: 60, run_attempt: 2, name: "test" }]);
        await takeover.start(work);
        github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
        await takeover.alarm();
        github.runAttemptStatus.mockResolvedValue("completed");
        github.rerunJob.mockResolvedValue("403: This workflow is already running");
        await takeover.alarm();
        github.workflowJobRunner.mockResolvedValue({
          status: "completed",
          runnerName: "relayrunner-move-42",
        });
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledOnce();
      });
    });
  });

  test("a provider that ran a job of the repo lately gets up to 10 minutes to start it", async () => {
    providerSeen.mockResolvedValue(true);
    const queuedAt = Date.now();
    await takeover.start({ ...work, queuedAt });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(providerSeen).toHaveBeenCalledWith("groundbox", 1, 7);
    expect(runner.complete).not.toHaveBeenCalled();
    expect(providerMissed).not.toHaveBeenCalled();
    expect(state.data.get("phase")).toBe("takeover");
    expect(state.alarm()).toBeGreaterThan(queuedAt);

    // Picked up on a later check.
    github.workflowJobRunner.mockResolvedValue({ status: "in_progress", runnerName: "gbx-1" });
    await takeover.alarm();
    expect(providerPicked).toHaveBeenCalledWith("groundbox", 1, queuedAt);
    expect(runner.complete).not.toHaveBeenCalled();
  });

  test("a slow start past 10 minutes is ended and the provider skipped for the repo", async () => {
    providerSeen.mockResolvedValue(true);
    await takeover.start({ ...work, queuedAt: Date.now() - 10 * 60_000 });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("Groundbox didn't start this job within 10 minutes"),
    });
    expect(providerMissed).toHaveBeenCalledWith("groundbox", 1, true, expect.any(Number));
    expect(state.data.get("phase")).toBe("rerun");
  });

  describe("a job sent to a provider that has run nothing in the repo since it missed a job", () => {
    const names = (inputs: { github?: string[]; skipped?: object[]; notInOrder?: string[] }) =>
      env.DB.prepare(
        'update route_decision set hosted = \'{"groundbox":["groundbox-2vcpu"]}\', github = ?1, skipped = ?2, not_in_order = ?3',
      )
        .bind(
          JSON.stringify(inputs.github ?? []),
          JSON.stringify(inputs.skipped ?? []),
          JSON.stringify(inputs.notInOrder ?? []),
        )
        .run();
    const check = async () => {
      providerSeen.mockResolvedValue(true);
      providerStillMissing.mockResolvedValue(true);
      github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
      const queuedAt = Date.now() - 60_000;
      await takeover.start({ ...work, queuedAt });
      await takeover.alarm();
      expect(providerStillMissing).toHaveBeenCalledWith("groundbox", 1, queuedAt);
    };

    test("is moved after a minute when another runner can take it", async () => {
      await names({ github: ["ubuntu-latest"] });
      await check();
      expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
        error: expect.stringMatching(
          /^Groundbox didn't start this job within a minute, and hasn't run a job in this repository since it last missed one.*re-running the relay/,
        ),
      });
      expect(providerMissed).toHaveBeenCalledWith("groundbox", 1, true, expect.any(Number));
      expect(state.data.get("phase")).toBe("rerun");
    });

    test.each([
      ["names no other runner", {}],
      ["names one the pick was skipping", { github: ["x"], skipped: [{ key: "github" }] }],
      ["names one that isn't in the order", { github: ["x"], notInOrder: ["github"] }],
    ])("keeps the 10 minutes when its relay %s", async (_, inputs) => {
      await names(inputs);
      await check();
      expect(runner.complete).not.toHaveBeenCalled();
      expect(state.data.get("phase")).toBe("takeover");
    });

    test("keeps the 10 minutes when its relay can't be re-run", async () => {
      await names({ github: ["ubuntu-latest"] });
      await addRelay("success", "checklane-2vcpu");
      await check();
      expect(runner.complete).not.toHaveBeenCalled();
    });

    test("stays when it's only in line there", async () => {
      await names({ github: ["ubuntu-latest"] });
      staysInLine.mockResolvedValue(true);
      await check();
      expect(runner.complete).not.toHaveBeenCalled();
      expect(state.data.get("inLine")).toBe(true);
    });

    test("is tried again after a minute when GitHub offers another job", async () => {
      await names({ github: ["ubuntu-latest"] });
      runner.message = offered(9, "lint");
      await check();
      expect(providerMissed).not.toHaveBeenCalled();
      expect(state.alarm()).toBeLessThanOrEqual(Date.now() + 60_000);
    });
  });

  describe("a job in line on a full provider", () => {
    const wait = async (minutes = 10) => {
      providerSeen.mockResolvedValue(true);
      github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
      await takeover.start({ ...work, queuedAt: Date.now() - minutes * 60_000 });
      await takeover.alarm();
    };

    test("stays there, and is ended once the provider stops", async () => {
      staysInLine.mockResolvedValue(true);
      const before = Date.now();
      await wait();
      expect(staysInLine).toHaveBeenCalledWith(
        "groundbox",
        expect.objectContaining({ runId: 9 }),
        true,
      );
      expect(runner.complete).not.toHaveBeenCalled();
      expect(state.alarm()).toBeGreaterThanOrEqual(before + 10 * 60_000);
      // New jobs still skip the provider, and later checks aren't new misses.
      expect(providerMissed).toHaveBeenCalledWith("groundbox", 1, true, expect.any(Number));
      await takeover.alarm();
      expect(providerMissed).toHaveBeenCalledOnce();
      expect(runner.complete).not.toHaveBeenCalled();

      staysInLine.mockResolvedValue(false);
      await takeover.alarm();
      expect(runner.complete).toHaveBeenCalledOnce();
      expect(state.data.get("phase")).toBe("rerun");
    });

    test("says when no single relay can be re-run", async () => {
      await addRelay("success", "checklane-2vcpu");
      staysInLine.mockResolvedValue(true);
      await wait();
      expect(staysInLine).toHaveBeenCalledWith("groundbox", expect.anything(), false);
    });

    test("gets fresh rate limit holds at each check", async () => {
      staysInLine.mockResolvedValue(true);
      state.data.set("rateLimitHolds", 3);
      await wait();
      expect(state.data.get("rateLimitHolds")).toBe(0);
    });

    test("is re-run however long it waited first", async () => {
      await wait(7 * 60);
      expect(runner.complete).toHaveBeenCalledOnce();
      const setAlarm = vi.spyOn(state.ctx.storage, "setAlarm");
      github.runAttemptStatus.mockResolvedValue("in_progress");
      await takeover.alarm();
      expect(setAlarm).toHaveBeenCalledOnce();
    });
  });

  test("a later attempt that misses again is ended without another re-run", async () => {
    await takeover.start({ ...work, runAttempt: 3 });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledOnce();
    expect(state.data.get("phase")).toBe("takeover");
  });

  const offered = (runId: number, jobDisplayName: string, attempt = 1) => ({
    jobDisplayName,
    contextData: {
      github: {
        t: 2,
        d: [
          { k: "repository", v: "acme/app" },
          { k: "run_id", v: String(runId) },
          { k: "run_attempt", v: String(attempt) },
        ],
      },
    },
  });

  test("a job of a called workflow offered under its caller's name is still the one", async () => {
    runner.message = offered(9, "build / test");
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("didn't pick up this job"),
    });
    expect(providerMissed).toHaveBeenCalled();
  });

  test("another job offered instead is ended as a mistake, and this one is tried again", async () => {
    runner.message = offered(10, "lint");
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    const before = Date.now();
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("took this job by mistake"),
    });
    expect(providerMissed).not.toHaveBeenCalled();
    expect(state.data.get("phase")).toBe("takeover");
    expect(state.alarm()).toBeGreaterThanOrEqual(before + 60_000);

    // Tried a few times at most.
    await takeover.alarm();
    const last = state.alarm();
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledTimes(3);
    expect(state.alarm()).toBe(last);
    expect(state.data.get("phase")).toBe("takeover");
  });

  test("two takeovers that end each other's jobs at once both re-run theirs right away", async () => {
    runner.message = offered(9, "lint");
    providerSeen.mockResolvedValue(true);
    await takeover.start({ ...work, queuedAt: Date.now() - 11 * 60_000 });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    runner.complete.mockImplementationOnce(async () => {
      await takeover.start({ ...work, mistaken: true });
    });
    await takeover.alarm();
    expect(state.data.get("phase")).toBe("rerun");
    expect(state.alarm()).toBeLessThanOrEqual(Date.now() + 30_000);
  });

  test("a job ended by mistake on a third attempt says it isn't re-run", async () => {
    runner.message = offered(10, "lint", 3);
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining('use "Re-run all jobs"'),
    });
    expect(startTakeover).not.toHaveBeenCalled();
  });

  test("a job ended by mistake gets re-run, even with no takeover of its own", async () => {
    runner.message = offered(10, "lint");
    github.attemptJobs.mockResolvedValue([
      { id: 76, name: "build", runner_name: "gbx-1" },
      { id: 77, name: "lint", runner_name: "relayrunner-move-42" },
    ]);
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(startTakeover).toHaveBeenCalledWith(
      "takeover:77",
      expect.objectContaining({ jobId: 77, jobName: "lint", runId: 10, mistaken: true }),
    );

    // That takeover re-runs the job itself once its run finishes, with no relay to re-run.
    const mistaken = new ProviderTakeover(memoryState().ctx as never, env);
    const [[, ended]] = startTakeover.mock.calls;
    expect(await mistaken.start(ended)).toBe(true);
    github.runAttemptStatus.mockResolvedValue("completed");
    github.rerunJob.mockResolvedValue(null);
    await mistaken.alarm();
    expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 77);
    expect(await env.DB.prepare("select * from job_retry").first()).toBeNull();
  });

  test("a job ended by mistake is found by its name while GitHub names no runner yet", async () => {
    runner.message = offered(10, "lint");
    github.attemptJobs.mockResolvedValue([
      { id: 76, name: "build", runner_name: "gbx-1" },
      { id: 77, name: "lint", runner_name: null },
    ]);
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(startTakeover).toHaveBeenCalledWith(
      "takeover:77",
      expect.objectContaining({ jobId: 77, jobName: "lint", mistaken: true }),
    );
  });

  test("a routed job's own takeover replaces one started for it as a mistake", async () => {
    const mistaken = { ...work, mistaken: true as const };
    expect(await takeover.start(mistaken)).toBe(true);
    expect(state.data.get("phase")).toBe("rerun");
    expect(await takeover.start(mistaken)).toBe(false);
    expect(await takeover.start(work)).toBe(true);
    expect(state.data.get("phase")).toBe("takeover");
    expect(await takeover.start(mistaken)).toBe(false);
  });

  test.each([
    { reason: "not_started" as const, reruns: "other" },
    // The machine didn't fail it, so the pick keeps the order it had.
    { reason: "orphaned" as const, reruns: "any" },
  ])(
    "a job ended as $reason has its relay re-run on $reruns runner",
    async ({ reason, reruns }) => {
      const moved = {
        ...work,
        key: "machine" as const,
        moved: { reason, machineId: "gh1" },
      };
      expect(await takeover.start(moved)).toBe(true);
      expect(state.data.get("phase")).toBe("rerun");
      github.runAttemptStatus.mockResolvedValue("completed");
      // The runner took it after all: nothing to re-run.
      github.workflowJobRunner.mockResolvedValue({ status: "completed", runnerName: "mini" });
      await takeover.alarm();
      expect(github.rerunJob).not.toHaveBeenCalled();

      await state.ctx.storage.put("relay", 41);
      github.workflowJobRunner.mockResolvedValue({
        status: "completed",
        runnerName: "relayrunner-end-abcdefabcdef-lq1z8k3a",
      });
      github.rerunJob.mockResolvedValue(null);
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 41);
      expect(await env.DB.prepare("select * from job_retry").first()).toMatchObject({
        kind: "runner_start",
        runner: reruns,
        failed_step: "machine",
        failed_machine_id: "gh1",
        status: "requested",
      });
    },
  );

  // The run's one relay (41) sent `build` (42) to groundbox-2vcpu, and `test` (50) names that label
  // itself.
  describe("a job that names the label itself, beside one the relay sent there", () => {
    const direct = { ...work, jobId: 50, jobName: "test" };
    const second = 1_000;
    const text = (k: string, v: string) => ({ k, v });
    const map = (d: object[]) => (d.length > 0 ? { t: 2, d } : { t: 2 });
    const needed = (outputs: Record<string, string>) =>
      map([
        text("result", "success"),
        { k: "outputs", v: map(Object.entries(outputs).map(([k, v]) => text(k, v))) },
      ]);
    // A claimed job's message. GitHub leaves `d` out of an empty context.
    const claimed = (name: string, contexts: Record<string, unknown> = {}, attempt = 1) => {
      const message = offered(9, name, attempt);
      return { ...message, contextData: { ...message.contextData, ...contexts } };
    };
    const independent = { needs: map([]) };
    const routed = { needs: map([{ k: "relay", v: needed({ runner: "groundbox-2vcpu" }) }]) };

    const storeJob = (id: number, name: string, createdAt: number, more: object = {}) => {
      const row = { run_attempt: 1, status: "queued", runner_name: null, ...more };
      return env.DB.prepare(
        "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, runner_name, labels, head_sha, github_created_at, created_at, updated_at) values (?1, 7, 1, 'acme/app', 9, ?2, ?3, 'job', ?4, ?5, '[\"groundbox-2vcpu\"]', 'abc', ?6, ?6, ?6)",
      )
        .bind(id, row.run_attempt, name, row.status, row.runner_name, createdAt)
        .run();
    };
    const relayStarted = (at: number) =>
      env.DB.prepare(
        "update workflow_job set github_created_at = ?1, started_at = ?2, conclusion = 'success' where id = 41",
      )
        .bind(at - 3 * second, at)
        .run();
    const finishRun = () => {
      github.runAttemptStatus.mockResolvedValue("completed");
      github.rerunJob.mockResolvedValue(null);
      github.attemptJobs.mockResolvedValue([
        { id: 41, run_attempt: 1, name: "relay", runner_name: "relayrunner-pick-41" },
        { id: 42, run_attempt: 1, name: "build", runner_name: "gbx-1" },
        { id: 50, run_attempt: 1, name: "test", runner_name: "relayrunner-move-50" },
      ]);
    };
    const message = () => runner.complete.mock.lastCall![2].error as string;

    beforeEach(() => {
      github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    });

    test("is re-run by its own id when claimed, without the relay or a miss", async () => {
      runner.message = claimed("test", independent);
      await takeover.start(direct);
      await takeover.alarm();
      expect(message()).toContain("took this job by mistake");
      expect(message()).toContain("re-runs it once the run finishes");
      expect(providerMissed).not.toHaveBeenCalled();
      finishRun();
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 50);
      expect(github.rerunFailedJobs).not.toHaveBeenCalled();
      expect(await env.DB.prepare("select * from job_retry").first()).toBeNull();
    });

    test("doesn't change how the routed job beside it is moved", async () => {
      runner.message = claimed("build", routed);
      await takeover.start({ ...work, jobName: "build" });
      await takeover.alarm();
      expect(message()).toContain("is re-running the relay");
      expect(providerMissed).toHaveBeenCalledOnce();
      finishRun();
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 41);
    });

    // A job that asked for `relayrunner` and has no decision, and started at `at`.
    const addPickJob = (at: number) =>
      env.DB.prepare(
        "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, conclusion, labels, head_sha, github_created_at, started_at, created_at, updated_at) select 43, installation_id, repository_id, repository_full_name, run_id, run_attempt, 'pr-title', kind, status, 'success', labels, head_sha, ?1, ?1, created_at, updated_at from workflow_job where id = 41",
      )
        .bind(at)
        .run();

    describe("in a run with a native check too", () => {
      const jobAt = Date.now() - 60 * second;
      // The check and `test` need nothing, so they start with the run, and the relay comes later.
      beforeEach(async () => {
        await relayStarted(jobAt + 10 * second);
        await addPickJob(jobAt - second);
      });
      const noteCheck = () => recordNativeCheckJob(createDb(env.DB), 43);

      test("is left alone when it queued before the relay, though after the check", async () => {
        await noteCheck();
        await takeover.start({ ...direct, queuedAt: jobAt });
        await takeover.alarm();
        expect(mintRepoFirst).not.toHaveBeenCalled();
        expect(providerMissed).not.toHaveBeenCalled();
      });

      test("isn't known before it's claimed when the other job could be a relay", async () => {
        runner.message = claimed("test", independent);
        await takeover.start({ ...direct, queuedAt: jobAt });
        await takeover.alarm();
        expect(message()).toContain("took this job by mistake");
        expect(providerMissed).not.toHaveBeenCalled();
      });

      test.each([
        ["the job itself when it names the label", direct, independent, 50, 0],
        ["the relay for the job it sent", { ...work, jobName: "build" }, routed, 41, 1],
      ])("re-runs %s", async (_, stuck, contexts, rerun, misses) => {
        await noteCheck();
        runner.message = claimed(stuck.jobName, contexts);
        await takeover.start({ ...stuck, queuedAt: jobAt + 20 * second });
        await takeover.alarm();
        expect(providerMissed).toHaveBeenCalledTimes(misses);
        finishRun();
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", rerun);
      });
    });

    test("is re-run after the relay when both got stuck", async () => {
      const own = memoryState();
      const other = new ProviderTakeover(own.ctx as never, env);
      await takeover.start({ ...work, jobName: "build" });
      await other.start(direct);
      runner.message = claimed("build", routed);
      await takeover.alarm();
      runner.message = claimed("test", independent);
      await other.alarm();
      expect(providerMissed).toHaveBeenCalledOnce();

      finishRun();
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenLastCalledWith("ghs_test", "acme/app", 41);
      // The relay's re-run took the attempt, so the other job waits for the next one to finish.
      github.currentRunAttempt.mockResolvedValue(2);
      await other.alarm();
      expect(github.rerunJob).toHaveBeenCalledOnce();
      github.workflowJobRunner.mockResolvedValue({
        status: "completed",
        runnerName: "relayrunner-move-50",
      });
      github.attemptJobs.mockResolvedValue([
        { id: 61, run_attempt: 2, name: "relay", runner_name: "relayrunner-pick-61" },
        { id: 62, run_attempt: 2, name: "build", runner_name: "checklane-1" },
        { id: 63, run_attempt: 2, name: "test", runner_name: "relayrunner-move-50" },
      ]);
      await other.alarm();
      expect(github.rerunJob).toHaveBeenCalledTimes(2);
      expect(github.rerunJob).toHaveBeenLastCalledWith("ghs_test", "acme/app", 63);
      const rows = await env.DB.prepare("select relay_job_id from job_retry").all();
      expect(rows.results).toEqual([{ relay_job_id: 41 }]);
    });

    test("is still known to be one when it's reset after the job was claimed", async () => {
      runner.message = claimed("test", independent);
      runner.complete.mockRejectedValueOnce(new Error("Durable Object reset"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await takeover.start(direct);
      await takeover.alarm();
      github.workflowJobRunner.mockResolvedValue({
        status: "completed",
        runnerName: "relayrunner-move-50",
      });
      await takeover.alarm();
      finishRun();
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 50);
    });

    test("says how to run it again on a third attempt", async () => {
      runner.message = claimed("test", independent, 3);
      await takeover.start({ ...direct, runAttempt: 3 });
      await takeover.alarm();
      expect(message()).toContain('use "Re-run all jobs"');
      expect(providerMissed).not.toHaveBeenCalled();
      expect(state.data.get("phase")).toBe("takeover");
    });

    test.each([
      ["whose message has no needs", "test", {}],
      ["whose needs can't be read", "test", { needs: { t: 2, d: [{ k: "relay", v: {} }] } }],
      ["in a called workflow with no inputs in its message", "ci / test", independent],
      [
        "in a called workflow that was passed the runner",
        "ci / test",
        { ...independent, inputs: map([text("runner", "groundbox-2vcpu")]) },
      ],
      [
        "that reads its runner from a relay's `runners`",
        "test",
        { needs: map([{ k: "relay", v: needed({ runners: '{"test":"groundbox-2vcpu"}' }) }]) },
      ],
      [
        "that gets its runner through another job",
        "test",
        { needs: map([{ k: "setup", v: needed({ os: "Groundbox-2vcpu" }) }]) },
      ],
    ])("a job %s still has the relay re-run", async (_, jobName, contexts) => {
      runner.message = claimed(jobName, contexts);
      await takeover.start({ ...direct, jobName });
      await takeover.alarm();
      expect(providerMissed).toHaveBeenCalledOnce();
      finishRun();
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 41);
    });

    test.each([
      ["that needs only other jobs", "test", { needs: map([{ k: "lint", v: needed({}) }]) }],
      [
        "in a called workflow that was passed no runner",
        "ci / test (a / b)",
        { ...independent, inputs: map([text("node", "24")]) },
      ],
      ["in a called workflow without inputs", "ci / test", { ...independent, inputs: map([]) }],
    ])("a job %s is re-run by its own id", async (_, jobName, contexts) => {
      runner.message = claimed(jobName, contexts);
      await takeover.start({ ...direct, jobName });
      await takeover.alarm();
      finishRun();
      await takeover.alarm();
      expect(providerMissed).not.toHaveBeenCalled();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 50);
    });

    describe("known before it's claimed", () => {
      test("is left alone when it queued before the relay started", async () => {
        const relayAt = Date.now() - 60 * second;
        await relayStarted(relayAt);
        await takeover.start({ ...direct, queuedAt: relayAt - 3 * second });
        await takeover.alarm();
        expect(mintRepoFirst).not.toHaveBeenCalled();
        expect(runner.complete).not.toHaveBeenCalled();
        expect(providerMissed).not.toHaveBeenCalled();
        expect(state.data.get("phase")).toBe("takeover");
      });

      test("still tells the Router that the provider picked it up", async () => {
        const relayAt = Date.now() - 60 * second;
        await relayStarted(relayAt);
        await takeover.start({ ...direct, queuedAt: relayAt - 3 * second });
        github.workflowJobRunner.mockResolvedValue({ status: "in_progress", runnerName: "gbx-1" });
        await takeover.alarm();
        expect(providerPicked).toHaveBeenCalledOnce();
      });

      test.each([
        ["in the second the relay started", 0],
        ["after the relay started", 8],
      ])("is still taken over when it queued %s", async (_, after) => {
        const relayAt = Date.now() - 60 * second;
        await relayStarted(relayAt);
        await takeover.start({ ...direct, queuedAt: relayAt + after * second });
        await takeover.alarm();
        expect(providerMissed).toHaveBeenCalledOnce();
      });

      test("goes by the first attempt's time once it's re-run", async () => {
        const relayAt = Date.now() - 600 * second;
        await relayStarted(relayAt);
        await storeJob(50, "test", relayAt - 3 * second, { status: "completed" });
        await takeover.start({ ...direct, jobId: 80, runAttempt: 2 });
        await takeover.alarm();
        expect(runner.complete).not.toHaveBeenCalled();
      });

      test("remembers what an earlier attempt's message said", async () => {
        const relayAt = Date.now() - 600 * second;
        await relayStarted(relayAt);
        await storeJob(50, "test", relayAt + 30 * second, {
          status: "completed",
          runner_name: "relayrunner-move-50",
        });
        runner.message = claimed("test", independent);
        await takeover.start(direct);
        await takeover.alarm();
        const again = memoryState();
        const rerun = new ProviderTakeover(
          again.ctx as never,
          {
            ...env,
            PROVIDER_TAKEOVER: {
              getByName: (name: string) => {
                expect(name).toBe("takeover:50");
                return takeover;
              },
            },
          } as unknown as Env,
        );
        runner.complete.mockClear();
        await rerun.start({ ...direct, jobId: 80, runAttempt: 2 });
        await rerun.alarm();
        expect(runner.complete).not.toHaveBeenCalled();
        expect(providerMissed).not.toHaveBeenCalled();
      });

      test("is ended without the relay when its sandbox can't start", async () => {
        const relayAt = Date.now() - 60 * second;
        await relayStarted(relayAt);
        const queuedAt = relayAt - 3 * second;
        await takeover.start({ ...direct, queuedAt, key: "mock", failed: "out of room" });
        await takeover.alarm();
        expect(message()).toContain("out of room");
        expect(message()).not.toContain("relay picks");
        expect(message()).not.toContain("re-running the relay");
        expect(state.data.get("phase")).toBe("takeover");
      });
    });

    test("ended in place of the routed one, only the relay and the job itself are re-run", async () => {
      const own = memoryState();
      const other = new ProviderTakeover(own.ctx as never, env);
      startTakeover.mockImplementation((_name: string, told: never) => other.start(told));
      await takeover.start({ ...work, jobName: "build" });
      await other.start(direct);
      github.attemptJobs.mockResolvedValue([
        { id: 50, run_attempt: 1, name: "test", runner_name: "relayrunner-move-42" },
      ]);
      runner.message = claimed("test", independent);
      await takeover.alarm();
      expect(message()).toContain("took this job by mistake");
      github.runAttemptStatus.mockResolvedValue("completed");
      github.rerunJob.mockResolvedValue(null);
      await other.alarm();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 50);
      expect(await env.DB.prepare("select * from job_retry").first()).toBeNull();
    });
  });

  describe("two stuck jobs whose takeovers end each other's job", () => {
    const swap = async () => {
      providerSeen.mockResolvedValue(true);
      const queuedAt = Date.now() - 10 * 60_000;
      const other = new ProviderTakeover(memoryState().ctx as never, env);
      const takeovers: Record<string, InstanceType<typeof ProviderTakeover>> = {
        "takeover:42": takeover,
        "takeover:77": other,
      };
      startTakeover.mockImplementation((name: string, w: never) => takeovers[name]!.start(w));
      await takeover.start({ ...work, queuedAt });
      await other.start({ ...work, jobId: 77, jobName: "lint", queuedAt });
      github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
      github.attemptJobs.mockResolvedValue([
        {
          id: 42,
          run_attempt: 1,
          name: "test",
          conclusion: "failure",
          runner_name: "relayrunner-move-77",
        },
        {
          id: 77,
          run_attempt: 1,
          name: "lint",
          conclusion: "failure",
          runner_name: "relayrunner-move-42",
        },
      ]);
      runner.message = offered(9, "lint");
      await takeover.alarm();
      runner.message = offered(9, "test");
      await other.alarm();
      github.runAttemptStatus.mockResolvedValue("completed");
      github.rerunJob.mockResolvedValue(null);
      github.rerunFailedJobs.mockImplementation(async () => {
        github.currentRunAttempt.mockResolvedValue(2);
        return null;
      });
      await takeover.alarm();
      await other.alarm();
    };

    test("re-run the relay once", async () => {
      await swap();
      expect(runner.complete).toHaveBeenCalledTimes(2);
      expect(github.rerunJob).toHaveBeenCalledOnce();
      expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 41);
      expect(github.rerunFailedJobs).not.toHaveBeenCalled();
    });

    test("re-run the failed jobs together, once, when several relays routed jobs", async () => {
      await addRelay("success", "checklane-2vcpu");
      await swap();
      expect(github.rerunJob).not.toHaveBeenCalled();
      expect(github.rerunFailedJobs).toHaveBeenCalledOnce();
      expect(github.rerunFailedJobs).toHaveBeenCalledWith("ghs_test", "acme/app", 9);
      // It doesn't use up the workspace's own retries.
      expect(await env.DB.prepare("select * from job_retry").first()).toBeNull();
    });
  });

  describe("re-running a job ended by mistake with no relay", () => {
    const mistaken = { ...work, mistaken: true as const };
    beforeEach(async () => {
      await takeover.start(mistaken);
      github.runAttemptStatus.mockResolvedValue("completed");
      github.attemptJobs.mockResolvedValue([
        { id: 42, run_attempt: 1, name: "test", runner_name: "relayrunner-move-77" },
        // Ended on purpose, by its own takeover.
        { id: 50, run_attempt: 1, name: "build", runner_name: "relayrunner-move-50" },
      ]);
    });

    test("shares one request when two takeovers see the same completed attempt", async () => {
      const other = new ProviderTakeover(memoryState().ctx as never, env);
      await other.start({ ...mistaken, jobId: 77, jobName: "lint" });
      github.attemptJobs.mockResolvedValue([
        { id: 42, run_attempt: 1, name: "test", runner_name: "relayrunner-move-77" },
        { id: 77, run_attempt: 1, name: "lint", runner_name: "relayrunner-move-42" },
      ]);
      github.rerunFailedJobs.mockResolvedValue(null);
      await Promise.all([takeover.alarm(), other.alarm()]);
      expect(github.rerunFailedJobs).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 9);
      expect(github.rerunJob).not.toHaveBeenCalled();
    });

    test("keeps the accepted group request across a restart and forgets a rate limit", async () => {
      const group = memoryState();
      const coordinator = () => new ProviderTakeover(group.ctx as never, env);
      const first = coordinator();
      github.rerunFailedJobs
        .mockRejectedValueOnce(new GitHubRateLimitError("limit", undefined, 600))
        .mockResolvedValue(null);
      expect(await first.rerunGroup(work)).toEqual({ waitMs: 600_000 });
      expect(await first.rerunGroup(work)).toEqual({ requestedBy: 42 });
      expect(await coordinator().rerunGroup({ ...work, jobId: 77 })).toEqual({ requestedBy: 42 });
      expect(github.rerunFailedJobs).toHaveBeenCalledTimes(2);
    });

    test("doesn't re-run the failed jobs of a newer attempt", async () => {
      github.currentRunAttempt.mockResolvedValue(2);
      expect(await takeover.rerunGroup(work)).toEqual({ current: 2 });
      expect(github.rerunFailedJobs).not.toHaveBeenCalled();
    });

    test("polls a stale attempt a bounded number of times without posting again", async () => {
      github.rerunJob.mockResolvedValue("403: This workflow is already running");
      await takeover.alarm();
      for (let i = 0; i < 3; i++) {
        expect(state.alarm()).not.toBeNull();
        await state.ctx.storage.deleteAlarm();
        await takeover.alarm();
      }
      expect(state.alarm()).toBeNull();
      expect(github.rerunJob).toHaveBeenCalledOnce();
    });

    test("doesn't poll after a permission refusal", async () => {
      github.rerunJob.mockResolvedValue("403: Resource not accessible by integration");
      await state.ctx.storage.deleteAlarm();
      await takeover.alarm();
      expect(state.alarm()).toBeNull();
    });

    test("leaves the jobs their own takeover ended", async () => {
      github.rerunJob.mockResolvedValue(null);
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 42);
      expect(github.rerunFailedJobs).not.toHaveBeenCalled();
    });

    test.each([
      { on: "gbx-1", reruns: 0 },
      { on: "relayrunner-move-77", reruns: 1 },
    ])(
      "waits for a newer attempt, and re-runs the job $reruns times when that lists it on $on",
      async ({ on, reruns }) => {
        github.rerunJob.mockResolvedValue(null);
        github.currentRunAttempt.mockResolvedValue(2);
        await takeover.alarm();
        expect(github.rerunJob).not.toHaveBeenCalled();
        github.workflowJobRunner.mockResolvedValue({
          status: "completed",
          runnerName: "relayrunner-move-77",
        });
        github.attemptJobs.mockResolvedValue([
          { id: 60, run_attempt: 2, name: "test", runner_name: on },
        ]);
        await takeover.alarm();
        expect(github.rerunJob).toHaveBeenCalledTimes(reruns);
        if (reruns) expect(github.rerunJob).toHaveBeenCalledWith("ghs_test", "acme/app", 60);
      },
    );

    // Attempt 2, started by another re-run, lists the jobs it left alone again under new ids.
    const inNextAttempt = async (jobs: { name: string; runner_name: string }[]) => {
      await env.DB.prepare(
        `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at) values (50, 7, 1, 'acme/app', 9, 1, 'build', 'job', 'completed', '["groundbox-2vcpu"]', 'abc', ?1, ?1, ?1)`,
      )
        .bind(Date.now())
        .run();
      github.rerunJob.mockResolvedValue(null);
      github.currentRunAttempt.mockResolvedValue(2);
      github.workflowJobRunner.mockResolvedValue({
        status: "completed",
        runnerName: "relayrunner-move-77",
      });
      await takeover.alarm();
      github.attemptJobs.mockResolvedValue(
        jobs.map((job, index) => ({ id: 60 + index, run_attempt: 2, ...job })),
      );
      await takeover.alarm();
    };

    test("leaves the jobs their own takeover ended, in a later attempt too", async () => {
      await inNextAttempt([
        { name: "build", runner_name: "relayrunner-move-50" },
        { name: "test", runner_name: "relayrunner-move-77" },
      ]);
      expect(github.rerunFailedJobs).not.toHaveBeenCalled();
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 61);
    });

    test("isn't mixed up with another job of the same name", async () => {
      await inNextAttempt([
        { name: "test", runner_name: "gbx-1" },
        { name: "test", runner_name: "relayrunner-move-77" },
      ]);
      expect(github.rerunJob).toHaveBeenCalledExactlyOnceWith("ghs_test", "acme/app", 61);
    });

    test("tries again when GitHub answers 5xx", async () => {
      github.rerunJob.mockResolvedValueOnce("502: Bad gateway").mockResolvedValueOnce(null);
      await takeover.alarm();
      expect(state.data.get("failures")).toBe(1);
      await takeover.alarm();
      expect(github.rerunJob).toHaveBeenCalledTimes(2);
      expect(state.data.get("failures")).toBe(0);
    });
  });

  test("telling a job's takeover of a mistake is tried again when Cloudflare fails the call", async () => {
    runner.message = offered(10, "lint");
    github.attemptJobs.mockResolvedValue([
      { id: 77, name: "lint", runner_name: "relayrunner-move-42" },
    ]);
    startTakeover.mockRejectedValueOnce(new Error("internal error; reference = abc"));
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(startTakeover).toHaveBeenCalledTimes(2);
  });

  test("a slow start that gets another job offered waits 10 minutes before the next try", async () => {
    providerSeen.mockResolvedValue(true);
    runner.message = offered(9, "lint");
    await takeover.start({ ...work, queuedAt: Date.now() - 10 * 60_000 });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    await takeover.alarm();
    expect(runner.complete).toHaveBeenCalledOnce();
    expect(providerMissed).not.toHaveBeenCalled();
    expect(state.alarm()).toBeGreaterThanOrEqual(Date.now() + 9 * 60_000);
    runner.message = offered(9, "test");
    await takeover.alarm();
    expect(state.data.get("phase")).toBe("rerun");
  });

  test("a job another takeover's runner ended has its relay re-run, without a miss", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockResolvedValue({
      status: "completed",
      runnerName: "relayrunner-move-77",
    });
    await takeover.alarm();
    expect(providerPicked).not.toHaveBeenCalled();
    expect(providerMissed).not.toHaveBeenCalled();
    expect(state.data.get("phase")).toBe("rerun");
  });

  test("a failed check is tried again, then given up", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockRejectedValue(new SyntaxError("Unexpected end of JSON input"));
    const before = Date.now();
    await takeover.alarm();
    expect(state.alarm()).toBeGreaterThanOrEqual(before + 30_000);
    expect(state.data.get("failures")).toBe(1);

    github.workflowJobRunner.mockResolvedValue({ status: "in_progress", runnerName: "gbx-1" });
    await takeover.alarm();
    expect(providerPicked).toHaveBeenCalledWith("groundbox", 1, work.queuedAt);
    expect(state.data.get("failures")).toBe(0);

    github.workflowJobRunner.mockRejectedValue(new Error("GitHub is down"));
    await takeover.alarm();
    await takeover.alarm();
    const lastRetry = state.alarm();
    await takeover.alarm();
    expect(state.data.get("failures")).toBe(2);
    expect(state.alarm()).toBe(lastRetry);
  });

  test("a check GitHub refused for its rate limit waits for the reset instead", async () => {
    await takeover.start(work);
    github.workflowJobRunner.mockRejectedValue(
      new GitHubRateLimitError("API rate limit exceeded for installation ID 7", undefined, 600),
    );

    const before = Date.now();
    await takeover.alarm();

    expect(state.data.get("failures")).toBeUndefined();
    expect(state.data.get("rateLimitHolds")).toBe(1);
    expect(state.data.get("phase")).toBe("takeover");
    const alarm = state.alarm()!;
    expect(alarm).toBeGreaterThanOrEqual(before + 600_000);
    expect(alarm).toBeLessThan(before + 631_000);
  });
});

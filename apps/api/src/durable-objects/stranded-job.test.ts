import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { recordNativeCheckJob } from "../routing/native-check-jobs.ts";
import { strandedMessage } from "../routing/stranded-jobs.ts";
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
const runner = vi.hoisted(() => ({
  request: {} as unknown,
  message: {} as Record<string, unknown>,
  complete: vi.fn(),
}));
vi.mock("../routing/repo-runner.ts", () => ({ mintRepoFirst: github.mint }));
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
  const startTakeover = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    github.mint.mockReset().mockResolvedValue(minted);
    github.jobStatus.mockReset().mockResolvedValue("queued");
    runner.request = {};
    runner.message = {};
    runner.complete.mockReset();
    startTakeover.mockReset();
    env = {
      ...(await createTestEnv()),
      PROVIDER_TAKEOVER: {
        getByName: (name: string) => ({ start: (w: unknown) => startTakeover(name, w) }),
      },
    } as unknown as Env;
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

  describe("re-running the job's relay", () => {
    // The run's relay (41) sent `build` (42) to the label. `other` (43) is on it in another run,
    // which has a relay (44) of its own.
    async function store({ runAttempt = 1, relays = 1 } = {}) {
      const now = Date.now();
      const label = `rr-${work.routeId}`;
      const insertJob = (id: number, runId: number, kind: string, name: string, on: string) =>
        env.DB.prepare(
          "insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, kind, status, conclusion, labels, head_sha, github_created_at, created_at, updated_at) values (?2, 7, 1, 'acme/app', ?3, ?4, ?5, ?6, ?8, ?9, ?7, 'abc', ?1, ?1, ?1)",
        ).bind(
          now,
          id,
          runId,
          runAttempt,
          name,
          kind,
          JSON.stringify([on]),
          ...(kind === "pick" ? ["completed", "success"] : ["queued", null]),
        );
      const insertPick = (runId: number, on: string) =>
        env.DB.prepare(
          "insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner, skipped, not_in_order, machine, github, created_at) values ('w1', 1, ?2, ?3, 'machine', ?4, '[]', '[]', '[]', '[]', ?1)",
        ).bind(now, runId, runAttempt, on);
      for (const sql of [
        "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
        "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      ])
        await env.DB.prepare(sql).bind(now).run();
      await env.DB.batch([
        insertJob(41, 9, "pick", "relay", "relayrunner"),
        insertJob(42, 9, "job", "build", label),
        insertPick(9, label),
        insertJob(44, 10, "pick", "relay", "relayrunner"),
        insertJob(43, 10, "job", "other", label),
        insertPick(10, label),
        ...(relays > 1 ? [insertJob(45, 9, "pick", "relay-2", "relayrunner")] : []),
        ...(relays > 1 ? [insertPick(9, label)] : []),
      ]);
    }
    const offered = (runId: number, jobDisplayName: string) => ({
      jobDisplayName,
      contextData: {
        github: {
          t: 2,
          d: [
            { k: "repository", v: "acme/app" },
            { k: "run_id", v: String(runId) },
            { k: "run_attempt", v: "1" },
          ],
        },
      },
    });
    const error = () => runner.complete.mock.calls[0]![2].error;

    test.each(["no_machine", "runner_failed", "not_routable", "orphaned", "paused"] as const)(
      "a job ended as %s has it re-run",
      async (reason) => {
        await store();
        await stranded.start({ ...work, reason, machineId: "m1" });
        await run();
        expect(startTakeover).toHaveBeenCalledExactlyOnceWith(
          "takeover:42",
          expect.objectContaining({
            jobId: 42,
            jobName: "build",
            workspaceId: "w1",
            runId: 9,
            key: "machine",
            label: `rr-${work.routeId}`,
            moved: { reason, machineId: "m1", relayId: 41 },
          }),
        );
        expect(error()).toBe(strandedMessage(reason, true));
      },
    );

    test.each([
      ["re-runs the relay beside a native check", true],
      ["re-runs nothing beside a relay whose decision is missing", false],
    ])("%s", async (_, native) => {
      await store({ relays: 2 });
      await env.DB.prepare(
        "delete from route_decision where run_id = 9 and id = (select max(id) from route_decision)",
      ).run();
      if (native) await recordNativeCheckJob(createDb(env.DB), 45);
      await stranded.start(work);
      await run();
      expect(startTakeover.mock.calls.map(([, told]) => told.moved.relayId)).toEqual(
        native ? [41] : [],
      );
      expect(error()).toBe(strandedMessage("orphaned", native));
    });

    test("follows the job GitHub handed over, though another one was asked for", async () => {
      await store();
      runner.message = offered(10, "other");
      await stranded.start({ ...work, reason: "paused" });
      await run();
      expect(startTakeover).toHaveBeenCalledExactlyOnceWith(
        "takeover:43",
        expect.objectContaining({ jobId: 43, jobName: "other", runId: 10 }),
      );
    });

    test.each([
      ["on a run's third attempt", { runAttempt: 3 }],
      ["when the relay that sent it can't be told", { relays: 2 }],
    ])("says how to recover instead %s", async (_, stored) => {
      await store(stored);
      await stranded.start(work);
      await run();
      expect(startTakeover).not.toHaveBeenCalled();
      expect(error()).toBe(strandedMessage("orphaned"));
    });

    test("goes by the relay the job needs when two sent jobs to the label", async () => {
      await store({ relays: 2 });
      await env.DB.prepare(
        "insert into route_decision_relay (decision_id, job) select id, case id when (select max(id) from route_decision where run_id = 9) then 'relay-2' else 'relay' end from route_decision",
      ).run();
      const label = `rr-${work.routeId}`;
      const outputs = { t: 2, d: [{ k: "runner", v: label }] };
      const message = offered(9, "build");
      runner.message = {
        ...message,
        contextData: {
          ...message.contextData,
          needs: { t: 2, d: [{ k: "relay-2", v: { t: 2, d: [{ k: "outputs", v: outputs }] } }] },
        },
      };
      await stranded.start(work);
      await run();
      expect(startTakeover).toHaveBeenCalledExactlyOnceWith(
        "takeover:42",
        expect.objectContaining({ moved: expect.objectContaining({ relayId: 45 }) }),
      );
      expect(error()).toBe(strandedMessage("orphaned", true));
    });

    test("re-runs nothing for a job that names the label itself, beside a relay that sent another job elsewhere", async () => {
      await store();
      await env.DB.prepare("update route_decision set runner = 'ubuntu-latest'").run();
      await stranded.start({ ...work, reason: "paused" });
      await run();
      expect(startTakeover).not.toHaveBeenCalled();
      expect(error()).toBe(strandedMessage("paused"));
    });

    test("re-runs nothing for a job that names the label itself, beside the job the relay sent there", async () => {
      await store();
      const message = offered(9, "build");
      runner.message = {
        ...message,
        contextData: { ...message.contextData, needs: { t: 2 }, inputs: { t: 2 } },
      };
      await stranded.start({ ...work, reason: "paused" });
      await run();
      expect(startTakeover).not.toHaveBeenCalled();
      expect(error()).toBe(strandedMessage("paused"));
    });

    test("re-runs nothing when the job GitHub handed over isn't stored yet", async () => {
      await store();
      runner.message = offered(9, "lint");
      await stranded.start({ ...work, reason: "paused" });
      await run();
      expect(startTakeover).not.toHaveBeenCalled();
      expect(error()).toBe(strandedMessage("paused"));
    });

    test("re-runs nothing when the job's name fits two jobs on the label", async () => {
      await store();
      await env.DB.prepare(
        "update workflow_job set run_id = 9, name = 'a / build' where id = 43",
      ).run();
      await env.DB.prepare("update workflow_job set name = 'b / build' where id = 42").run();
      runner.message = offered(9, "build");
      await stranded.start({ ...work, reason: "paused" });
      await run();
      expect(startTakeover).not.toHaveBeenCalled();
      expect(error()).toBe(strandedMessage("paused"));
    });

    test("still ends the job when the re-run can't be started", async () => {
      await store();
      startTakeover.mockRejectedValue(new Error("overloaded"));
      await stranded.start(work);
      await run();
      expect(error()).toBe(strandedMessage("orphaned"));
    });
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
        expect(await told({ status: "in_progress" }, reason)).toBe(strandedMessage("shared_relay"));
      },
    );

    test.each<[string, Partial<JobRow>]>([
      ["was skipped", { status: "completed", conclusion: "skipped" }],
      ["is from another attempt", { runAttempt: 2 }],
      ["is from another run", { runId: 10 }],
      ["has its own relay", { labels: ["rr-0123456789ab"] }],
    ])("keeps the reason when the other job %s", async (_, other) => {
      expect(await told(other, "not_routable")).toBe(strandedMessage("not_routable"));
    });

    test("keeps a reason that sharing a relay doesn't explain", async () => {
      expect(await told({}, "no_machine")).toBe(strandedMessage("no_machine"));
    });
  });
});

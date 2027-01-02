// A claimed relay's answer on its way to GitHub, through PickRunner and the real runner protocol:
// only GitHub's side is faked.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import { testJitConfig } from "../routing/testing-jit.ts";
import { createTestEnv } from "../testing.ts";
import { memoryState } from "./test-state.ts";

const broker = "https://broker.test/runner";
const tokenUrl = "https://auth.test/token";
const service = "https://run.test/service";

const github = vi.hoisted(() => ({ mint: vi.fn() }));
vi.mock("../routing/runner-protocol.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/runner-protocol.ts")>()),
  latestRunnerVersion: async () => "2.338.2",
}));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: github.mint,
}));

const { PickRunner } = await import("./pick-runner.ts");
const { ProviderTakeover } = await import("./provider-takeover.ts");

const work = {
  jobId: 42,
  installationId: 7,
  repo: "acme/app",
  workspaceId: "w1",
  queuedAt: Date.now() - 180_000,
};
const dictionary = (values: Record<string, string>) => ({
  t: 2,
  d: Object.entries(values).map(([k, v]) => ({ k, v })),
});
const message = (jobId: number, steps: unknown[], inputs: Record<string, string>) => ({
  jobId: "job-1",
  jobDisplayName: "relay-test / RelayRunner",
  plan: { planId: "plan-1" },
  steps,
  contextData: {
    github: dictionary({
      repository: "acme/app",
      run_id: "9001",
      run_attempt: "1",
      workflow: "CI",
      workflow_ref: "acme/app/.github/workflows/ci.yml@refs/heads/main",
      sha: "a".repeat(40),
    }),
    inputs: dictionary(inputs),
    job: dictionary({ check_run_id: String(jobId) }),
  },
  resources: {
    endpoints: [
      {
        name: "SystemVssConnection",
        url: service,
        authorization: { parameters: { AccessToken: "job-token" } },
      },
    ],
  },
});

let encodedJitConfig: string;
beforeAll(async () => {
  encodedJitConfig = (await testJitConfig(broker, tokenUrl)).encoded;
});

describe("a claimed relay's answer", () => {
  const { setTimeout: realSetTimeout } = globalThis;
  const route = vi.fn();
  let env: Env;
  let state: ReturnType<typeof memoryState>;
  let pick: InstanceType<typeof PickRunner>;
  // The job as GitHub has it, and the bodies of the completions sent to it.
  let job: { status: string; conclusion: string | null; completed_at?: string };
  let completions: string[];
  let claimedAt: number;
  let claimedJob: number;
  let inputs: Record<string, string>;
  let steps: unknown[];
  // How GitHub answers the nth completion (from 0), or throws.
  let respond: (n: number) => Response | Promise<Response>;
  const accept = () => {
    job = { status: "completed", conclusion: "success" };
    return new Response(null, { status: 204 });
  };

  beforeEach(async () => {
    for (const level of ["info", "log", "warn", "error"] as const)
      vi.spyOn(console, level)
        .mockReset()
        .mockImplementation(() => {});
    route.mockReset().mockResolvedValue({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [],
      notInOrder: [],
    });
    github.mint.mockReset().mockResolvedValue({
      jit: { runnerId: 9, encodedJitConfig, labels: ["relayrunner"] },
      scope: { kind: "repo", repo: "acme/app" },
    });
    job = { status: "queued", conclusion: null };
    completions = [];
    claimedJob = work.jobId;
    inputs = { github: "ubuntu-latest" };
    steps = [];
    respond = accept;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const { pathname } = new URL(url);
      if (url === tokenUrl) return Response.json({ access_token: "runner-token" });
      if (pathname.endsWith("/session")) return Response.json({ sessionId: "session-1" });
      if (pathname.endsWith("/message"))
        return Response.json({
          messageType: "RunnerJobRequest",
          body: JSON.stringify({ runner_request_id: "1", run_service_url: service }),
        });
      if (pathname.endsWith("/acquirejob")) {
        claimedAt = Date.now();
        job = { status: "in_progress", conclusion: null };
        return Response.json(message(claimedJob, steps, inputs));
      }
      if (pathname.endsWith("/completejob")) {
        completions.push(String(init.body));
        return respond(completions.length - 1);
      }
      if (pathname === `/repos/acme/app/actions/jobs/${claimedJob}`) return Response.json(job);
      return new Response(null, { status: 204 });
    });

    env = await createTestEnv();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (70, 7, 'acme/app', true, ?1, ?1, ?1)",
    ])
      await env.DB.prepare(sql).bind(Date.now()).run();
    state = memoryState();
    pick = new PickRunner(
      state.ctx as never,
      { ...env, ROUTER: { getByName: () => ({ route }) } } as never,
    );
    await pick.start(work);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function run() {
    let ended = false;
    const alarm = pick.alarm().finally(() => (ended = true));
    alarm.catch(() => {});
    // The database answers in real time, and only then does the next wait start.
    while (!ended) {
      await vi.runAllTimersAsync();
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
    await alarm;
  }

  const decisions = async () =>
    (await env.DB.prepare("select run_id, pick_job_id, runner from route_decision").all()).results;
  const decision = { run_id: 9001, pick_job_id: "job-1", runner: "ubuntu-latest" };
  // The pick's wide event, from whichever console method it was written with.
  const finished = () =>
    [console.info, console.log, console.warn, console.error]
      .flatMap((method) => vi.mocked(method).mock.calls)
      .map(([line]) => (typeof line === "string" ? JSON.parse(line) : line))
      .find((line) => line.event === "pick.finished");

  test("reaches GitHub after a 503, unchanged, and its decision is saved once", async () => {
    respond = (n) => (n === 0 ? new Response("unavailable", { status: 503 }) : accept());
    await run();
    expect(completions).toHaveLength(2);
    expect(completions[1]).toBe(completions[0]);
    expect(JSON.parse(completions[0]!)).toMatchObject({
      conclusion: "succeeded",
      outputs: { runner: { value: "ubuntu-latest", isSecret: false } },
    });
    expect(route).toHaveBeenCalledTimes(1);
    expect(await decisions()).toEqual([decision]);
    expect(finished()).toMatchObject({ result: "routed", claimed: "own", next: "done" });
    expect(github.mint).toHaveBeenCalledTimes(1);
  });

  test("stops measuring the queue at the claim even when the answer takes time", async () => {
    respond = () => {
      vi.advanceTimersByTime(15_000);
      return accept();
    };
    await run();
    expect(finished()).toMatchObject({ claimedJobId: 42, queuedForMs: claimedAt - work.queuedAt });
  });

  test("measures another relay from its own webhook and still rechecks the original", async () => {
    claimedJob = 43;
    const queuedAt = Date.now() - 1_000;
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at)
       values (43, 7, 70, 'acme/app', 9001, 1, 'relay', 'pick', 'queued', '["relayrunner"]', 'abc', ?1, ?1, ?1)`,
    )
      .bind(queuedAt)
      .run();
    await run();
    expect(finished()).toMatchObject({
      result: "routed",
      claimed: "other",
      claimedJobId: 43,
      next: "rearm",
      queuedForMs: claimedAt - queuedAt,
    });
  });

  test("omits the wait when the other job's webhook hasn't arrived", async () => {
    claimedJob = 43;
    await run();
    expect(finished()).toMatchObject({ result: "routed", claimedJobId: 43, next: "rearm" });
    expect(finished()).not.toHaveProperty("queuedForMs");
  });

  test("a matrix gets one ordered answer and a separate decision for each leg", async () => {
    inputs = {
      jobs: "build: { github: ubuntu-latest }\ntest: { github: ubuntu-latest, count: 2 }",
    };
    route.mockResolvedValueOnce({
      runner: "ubuntu-24.04",
      step: "github",
      skipped: [],
      notInOrder: [],
    });
    await run();
    expect(completions).toHaveLength(1);
    const answer = JSON.parse(completions[0]!);
    expect(answer.conclusion).toBe("succeeded");
    expect(Object.keys(answer.outputs)).toEqual(["runners"]);
    expect(JSON.parse(answer.outputs.runners.value)).toEqual({
      build: "ubuntu-24.04",
      test: ["ubuntu-latest", "ubuntu-latest"],
    });
    const jobs = route.mock.calls.map(([job]) => job);
    expect(jobs.map((job) => [job.batch, job.uncounted])).toEqual([
      [true, undefined],
      [true, true],
      [true, true],
    ]);
    expect(new Set(jobs.map((job) => job.routeId)).size).toBe(3);
    expect((await decisions()).map((row) => row.pick_job_id).sort()).toEqual([
      "job-1:build",
      "job-1:test (1)",
      "job-1:test (2)",
    ]);
  });

  test("one refused leg fails the entire relay without publishing partial outputs", async () => {
    inputs = { jobs: "test: { github: ubuntu-latest, count: 2 }" };
    route.mockResolvedValueOnce({
      runner: null,
      reason: "No runner available: capped",
      skipped: [],
      notInOrder: [],
    });
    await run();
    expect(completions).toHaveLength(1);
    const answer = JSON.parse(completions[0]!);
    expect(answer.conclusion).toBe("failed");
    expect(answer.outputs).toEqual({});
    expect(finished()).toMatchObject({
      result: "no_runner",
      reason: expect.stringContaining("test (1) (capped)"),
      next: "done",
    });
    expect(await decisions()).toHaveLength(2);
    expect(state.data.has("handoff:job-1")).toBe(false);
  });

  test("an installation that cannot see the claimed repo never calls a router", async () => {
    await env.DB.prepare("delete from github_repository").run();
    await run();
    expect(route).not.toHaveBeenCalled();
    expect(JSON.parse(completions[0]!)).toMatchObject({ conclusion: "failed" });
    expect(finished()).toMatchObject({ result: "no_runner", next: "done" });
  });

  test("counts as given when GitHub took it but its response was lost", async () => {
    // The first try times out after GitHub completed the job, which it then no longer finds.
    respond = (n) => {
      if (n > 0) return new Response("job not found", { status: 404 });
      accept();
      throw new DOMException("The request timed out.", "TimeoutError");
    };
    await run();
    expect(completions).toHaveLength(2);
    expect(completions[1]).toBe(completions[0]);
    expect(route).toHaveBeenCalledTimes(1);
    expect(await decisions()).toEqual([decision]);
    expect(finished()).toMatchObject({ result: "routed", next: "done" });
    expect(console.error).not.toHaveBeenCalled();
  });

  test("waits for GitHub to show the job as completed", async () => {
    respond = (n) => {
      if (n > 0) return new Response("job not found", { status: 404 });
      setTimeout(accept, 2_000);
      throw new TypeError("Network connection lost.");
    };
    await run();
    expect(await decisions()).toEqual([decision]);
  });

  test.each([
    ["cancelled", { status: "completed", conclusion: "cancelled" }],
    ["ended by GitHub", { status: "completed", conclusion: "failure" }],
    ["still in progress", { status: "in_progress", conclusion: null }],
  ])("isn't taken as given when the job is %s", async (_, ended) => {
    respond = (n) => {
      job = ended;
      return new Response("", { status: n === 0 ? 502 : 404 });
    };
    await run();
    expect(await decisions()).toEqual([]);
    expect(finished()).toMatchObject({ result: "error", stage: "answer", claimed: "own" });
  });

  test("isn't sent again once GitHub refuses it", async () => {
    respond = () => new Response("bad request", { status: 400 });
    await run();
    expect(completions).toHaveLength(1);
    expect(await decisions()).toEqual([]);
    expect(finished()).toMatchObject({
      level: "error",
      result: "error",
      unanswered: true,
      next: "done",
    });
  });

  test("gives up within the 10 minutes GitHub gives the claim, saying so", async () => {
    respond = () => new Response("unavailable", { status: 503 });
    await run();
    expect(Date.now() - claimedAt).toBeGreaterThan(8 * 60_000);
    expect(Date.now() - claimedAt).toBeLessThan(10 * 60_000);
    expect(new Set(completions).size).toBe(1);
    expect(route).toHaveBeenCalledTimes(1);
    expect(await decisions()).toEqual([]);
    expect(finished()).toMatchObject({
      level: "error",
      result: "error",
      stage: "answer",
      unanswered: true,
      next: "done",
    });
    // Another runner couldn't get the job, so none is started.
    expect(state.data.get("work")).toBeUndefined();
    expect(github.mint).toHaveBeenCalledTimes(1);
  });

  describe("for a native check", () => {
    const noted = async () =>
      (await env.DB.prepare("select job_id from native_check_job").all()).results;
    beforeEach(() => {
      steps = [
        {
          type: "action",
          reference: { type: "repository", name: "relayrunner/actions", path: "checks/pr-title" },
        },
      ];
    });

    test("is sent again after a 503, with the job noted as a check", async () => {
      respond = (n) => (n === 0 ? new Response("unavailable", { status: 503 }) : accept());
      await run();
      expect(completions).toHaveLength(2);
      expect(completions[1]).toBe(completions[0]);
      expect(finished()).toMatchObject({ result: "check_failed", claimed: "own", next: "done" });
      expect(await noted()).toEqual([{ job_id: 42 }]);
      expect(await decisions()).toEqual([]);
    });

    test("leaves the job noted as a check when GitHub never confirms it", async () => {
      respond = () => new Response("bad request", { status: 400 });
      await run();
      expect(finished()).toMatchObject({ result: "error", unanswered: true });
      expect(await noted()).toEqual([{ job_id: 42 }]);
    });

    test("isn't mistaken for a relay's, which has no decision when it's never confirmed", async () => {
      steps = [];
      respond = () => new Response("bad request", { status: 400 });
      await run();
      expect(await decisions()).toEqual([]);
      expect(await noted()).toEqual([]);
    });
  });

  test("still starts a runner for its own job when the one it claimed can't be answered", async () => {
    claimedJob = 43;
    respond = () => new Response("bad request", { status: 400 });
    await run();
    expect(finished()).toMatchObject({ level: "error", claimed: "other", next: "rearm" });
    expect(state.data.get("work")).toEqual(work);
  });

  // The routed job queues as soon as GitHub takes the answer, before its decision is saved, so the
  // pick runner's handoff (src/routing/pick-handoff.ts) has to watch it.
  describe("sending a job to a hosted provider", () => {
    const LABEL = "groundbox-2vcpu";
    const BUILD = 50;
    const SIBLING = 51;
    const hosted = { run_id: 9001, pick_job_id: "job-1", runner: LABEL };
    let takeovers: Map<string, ReturnType<typeof memoryState>>;
    const githubTime = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

    beforeEach(async () => {
      takeovers = new Map();
      route.mockResolvedValue({ runner: LABEL, step: "groundbox", skipped: [], notInOrder: [] });
      env = {
        ...env,
        ROUTER: { getByName: () => ({ route }) },
        PICK_RUNNER: { getByName: () => pick },
        PROVIDER_TAKEOVER: {
          getByName: (name: string) => {
            const watcher = takeovers.get(name) ?? memoryState();
            takeovers.set(name, watcher);
            return new ProviderTakeover(watcher.ctx as never, env);
          },
        },
      } as unknown as Env;
      pick = new PickRunner(state.ctx as never, env);
      await queued(work.jobId, "relay-test / RelayRunner", "relayrunner");
    });

    const queued = (id: number, name: string, label: string) =>
      processWebhook(env, {
        event: "workflow_job",
        deliveryId: `d-${id}`,
        action: "queued",
        installationId: 7,
        receivedAt: new Date().toISOString(),
        repository: { id: 70, fullName: "acme/app" },
        job: {
          id,
          runId: 9001,
          runAttempt: 1,
          name,
          workflowName: "CI",
          status: "queued",
          conclusion: null,
          labels: [label],
          headBranch: "main",
          headSha: "abc",
          runnerName: null,
          createdAt: githubTime(),
        },
      } as Parameters<typeof processWebhook>[1]);
    // GitHub takes the answer and queues the job that needed it.
    const take = async () => {
      job = { status: "completed", conclusion: "success", completed_at: githubTime() };
      await queued(BUILD, "test", LABEL);
    };
    const gone = () => new Response("job not found", { status: 404 });
    const handoffs = () => [...state.data.keys()].filter((key) => key.startsWith("handoff:"));
    const nextAlarm = async () => {
      vi.setSystemTime(Math.max(Date.now(), state.alarm()!));
      await run();
    };
    const expectOneWatch = async () => {
      expect(await decisions()).toEqual([hosted]);
      expect([...takeovers.keys()]).toEqual([`takeover:${BUILD}`]);
      const watcher = takeovers.get(`takeover:${BUILD}`)!;
      expect(watcher.data.get("work")).toMatchObject({ jobId: BUILD, label: LABEL });
      expect(watcher.alarm()).toBeGreaterThan(Date.now());
      expect(handoffs()).toEqual([]);
      expect(state.alarm()).toBeNull();
      expect(route).toHaveBeenCalledTimes(1);
    };

    test("is saved and watched once when GitHub took it but its response was lost", async () => {
      respond = async (n) => {
        if (n > 0) return gone();
        await take();
        throw new DOMException("The request timed out.", "TimeoutError");
      };
      await run();
      expect(finished()).toMatchObject({ result: "routed", next: "done" });
      await expectOneWatch();
    });

    test("is saved and watched once when GitHub shows it only after the pick ended", async () => {
      let taken = job;
      respond = async (n) => {
        if (n > 0) return gone();
        await take();
        taken = job;
        job = { status: "in_progress", conclusion: null };
        throw new TypeError("Network connection lost.");
      };
      await run();
      expect(finished()).toMatchObject({ result: "error", stage: "answer", next: "done" });
      expect(await decisions()).toEqual([]);
      expect(takeovers.size).toBe(0);

      job = taken;
      await nextAlarm();
      await expectOneWatch();
    });

    test("saves and watches nothing when GitHub never took it", async () => {
      // A job that names the label itself queues meanwhile.
      respond = async (n) => {
        if (n === 0) await queued(SIBLING, "other", LABEL);
        return new Response("unavailable", { status: 503 });
      };
      await run();
      expect(finished()).toMatchObject({ result: "error", unanswered: true, next: "done" });
      // GitHub still has the relay in progress, then ends it.
      await nextAlarm();
      expect(handoffs()).toHaveLength(1);
      job = { status: "completed", conclusion: "failure", completed_at: githubTime() };
      await nextAlarm();
      expect(await decisions()).toEqual([]);
      expect(takeovers.size).toBe(0);
      expect(handoffs()).toEqual([]);
      expect(state.alarm()).toBeNull();
      expect(github.mint).toHaveBeenCalledTimes(1);
    });

    test("leaves alone a job that queued while GitHub was turning the answer away", async () => {
      respond = async (n) => {
        if (n === 0) await queued(SIBLING, "other", LABEL);
        if (n < 4) return new Response("unavailable", { status: 503 });
        await take();
        return new Response(null, { status: 204 });
      };
      await run();
      await expectOneWatch();
    });
  });
});

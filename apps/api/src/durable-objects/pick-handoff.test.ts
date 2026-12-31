// The two orders a routed job's `queued` webhook and its relay's decision can come in, through the
// real webhook consumer, PickRunner and ProviderTakeover on one database. Only GitHub is faked.
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { processWebhook } from "../ingest/webhook-queue.ts";
import { createTestEnv } from "../testing.ts";
import { HANDOFF_WINDOW_MS } from "../routing/pick-handoff.ts";
import { memoryState } from "./test-state.ts";

const github = vi.hoisted(() => ({
  workflowJobState: vi.fn(),
  workflowJobRunner: vi.fn(),
  attemptJobs: vi.fn(),
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  ...github,
}));
const runner = vi.hoisted(() => ({ claim: vi.fn(), complete: vi.fn() }));
vi.mock("../routing/runner-protocol.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/runner-protocol.ts")>()),
  latestRunnerVersion: async () => "2.338.2",
  decodeJitConfig: () => ({}),
  RunnerClient: class {
    claim = runner.claim;
    complete = runner.complete;
    openSession = async () => {};
    closeSession = async () => {};
    poll = async () => ({ runner_request_id: "1" });
  },
}));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: async () => ({
    jit: { runnerId: 9, encodedJitConfig: "", labels: [] },
    scope: { kind: "repo", repo: "acme/app" },
  }),
}));

const { PickRunner } = await import("./pick-runner.ts");
const { ProviderTakeover } = await import("./provider-takeover.ts");

const RELAY = 41;
const BUILD = 42;
const SIBLING = 43;
const RUN = 9001;
const LABEL = "groundbox-2vcpu";
const START = Date.parse("2026-12-30T12:00:00Z");

const dictionary = (values: Record<string, string>) => ({
  t: 2,
  d: Object.entries(values).map(([k, v]) => ({ k, v })),
});

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

describe("a hosted job whose queued webhook and decision race", () => {
  let env: Env;
  let relay: ReturnType<typeof memoryState>;
  let pick: InstanceType<typeof PickRunner>;
  let takeovers: Map<
    string,
    { state: ReturnType<typeof memoryState>; object: InstanceType<typeof ProviderTakeover> }
  >;
  const starts = vi.fn();
  const route = vi.fn();
  const providerMissed = vi.fn();
  // The database turns away what `refused` matches.
  let refused: RegExp | null;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    for (const method of ["log", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => {});
    for (const fn of [
      ...Object.values(github),
      ...Object.values(runner),
      starts,
      route,
      providerMissed,
    ])
      fn.mockReset();
    refused = null;
    takeovers = new Map();
    route.mockResolvedValue({ runner: LABEL, step: "groundbox", skipped: [], notInOrder: [] });
    const base = await createTestEnv();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      "insert into github_repository (id, installation_id, full_name, private, github_state_at, created_at, updated_at) values (70, 7, 'acme/app', true, ?1, ?1, ?1)",
    ])
      await base.DB.prepare(sql).bind(START).run();
    env = {
      ...base,
      DB: {
        ...base.DB,
        prepare: (sql: string) => {
          if (refused?.test(sql)) throw new Error("the database is out of disk space");
          return base.DB.prepare(sql);
        },
      },
      ROUTER: {
        getByName: () => ({
          route,
          providerSeen: async () => false,
          staysInLine: async () => false,
          providerMissed,
          providerPicked: async () => {},
        }),
      },
      PICK_RUNNER: { getByName: () => pick },
      PROVIDER_TAKEOVER: {
        getByName: (name: string) => ({
          start: (work: never) => {
            starts(name, work);
            return takeover(name).object.start(work);
          },
        }),
      },
    } as unknown as Env;
    relay = memoryState();
    pick = new PickRunner(relay.ctx as never, env);
    claims(RELAY);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function takeover(name: string) {
    let found = takeovers.get(name);
    if (!found) {
      const state = memoryState();
      found = { state, object: new ProviderTakeover(state.ctx as never, env) };
      takeovers.set(name, found);
    }
    return found;
  }

  // GitHub hands the pick runner this relay.
  function claims(relayJobId: number) {
    runner.claim.mockResolvedValue({
      message: {
        jobId: "relay-job",
        jobDisplayName: "relay-build / RelayRunner",
        plan: { planId: "plan" },
        steps: [],
        contextData: {
          github: dictionary({
            repository: "acme/app",
            run_id: String(RUN),
            run_attempt: "1",
            workflow: "CI",
          }),
          job: { t: 2, d: [{ k: "check_run_id", v: { t: 4, n: relayJobId } }] },
          inputs: dictionary({ groundbox: LABEL }),
        },
      },
    });
  }

  const webhook = (
    id: number,
    name: string,
    labels: string[],
    { action = "queued", createdAt = Date.now(), ...job }: Record<string, unknown> = {},
  ) =>
    processWebhook(env, {
      event: "workflow_job",
      deliveryId: `d-${id}`,
      action,
      installationId: 7,
      receivedAt: new Date().toISOString(),
      repository: { id: 70, fullName: "acme/app" },
      job: {
        id,
        runId: RUN,
        runAttempt: 1,
        name,
        workflowName: "CI",
        status: action,
        conclusion: null,
        labels,
        headBranch: "main",
        headSha: "abc",
        runnerName: null,
        // GitHub's times have no milliseconds.
        createdAt: new Date(createdAt as number).toISOString().replace(/\.\d+Z$/, "Z"),
        ...job,
      },
    } as JobMessage);

  const relayQueued = () => webhook(RELAY, "relay-build / RelayRunner", ["relayrunner"]);
  const buildQueued = (more?: Record<string, unknown>) => webhook(BUILD, "build", [LABEL], more);
  const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);
  // Runs the pick's alarm when it's due.
  const nextAlarm = async () => {
    const at = relay.alarm();
    expect(at).not.toBeNull();
    if (at! > Date.now()) vi.setSystemTime(at!);
    await pick.alarm();
  };
  const decisions = async () =>
    (await env.DB.prepare("select runner from route_decision").all()).results;
  const watched = () => [...takeovers.keys()];

  test("is watched when the webhook comes first, with no replay, and moves off the provider", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => {
      wait(700);
      expect(await buildQueued()).toMatchObject({ handler: "provider_job", watched: false });
    });
    await pick.alarm();

    expect(watched()).toEqual([`takeover:${BUILD}`]);
    expect(starts).toHaveBeenCalledWith(`takeover:${BUILD}`, {
      jobId: BUILD,
      jobName: "build",
      workflow: "CI",
      installationId: 7,
      workspaceId: "w1",
      repo: "acme/app",
      repositoryId: 70,
      runId: RUN,
      runAttempt: 1,
      key: "groundbox",
      label: LABEL,
      queuedAt: Math.floor((START + 2_200) / 1000) * 1000,
    });
    // Nothing is left to do, so nothing wakes the object again.
    expect(relay.alarm()).toBeNull();
    expect([...relay.data.keys()].filter((key) => key.startsWith("handoff"))).toEqual([]);

    // The watcher works as one the webhook started: the provider never came, so the job ends.
    await webhook(RELAY, "relay-build / RelayRunner", ["relayrunner"], {
      action: "completed",
      createdAt: START,
      conclusion: "success",
    });
    github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
    const { state, object } = takeover(`takeover:${BUILD}`);
    vi.setSystemTime(state.alarm()!);
    runner.claim.mockResolvedValue({ message: { jobDisplayName: "build", contextData: {} } });
    runner.complete.mockReset();
    await object.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("is re-running the relay to pick another runner"),
    });
    expect(state.data.get("phase")).toBe("rerun");
  });

  test("is watched once when the decision comes first, however often the webhook does", async () => {
    await relayQueued();
    wait(1_500);
    await pick.alarm();
    expect(await decisions()).toEqual([{ runner: LABEL }]);
    expect(watched()).toEqual([]);

    expect(await buildQueued()).toMatchObject({ watched: true });
    const { state } = takeover(`takeover:${BUILD}`);
    const alarm = state.alarm();
    wait(20_000);
    await buildQueued({ createdAt: START });
    // The relay's webhook again: its pick runner doesn't start over.
    await relayQueued();
    await pick.alarm();
    expect(watched()).toEqual([`takeover:${BUILD}`]);
    expect(state.alarm()).toBe(alarm);
    expect(runner.complete).toHaveBeenCalledTimes(1);
  });

  test("has one watcher when both sides start it", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => void (await buildQueued()));
    await pick.alarm();
    const { state } = takeover(`takeover:${BUILD}`);
    const alarm = state.alarm();
    wait(5_000);
    await buildQueued({ createdAt: START + 1_500 });
    expect(starts).toHaveBeenCalledTimes(2);
    expect(watched()).toEqual([`takeover:${BUILD}`]);
    expect(state.alarm()).toBe(alarm);
  });

  test("leaves a sibling that names the label itself alone", async () => {
    await relayQueued();
    await webhook(SIBLING, "test", [LABEL]);
    // Answered within the second both queued in, which is all GitHub's times tell.
    wait(400);
    runner.complete.mockImplementationOnce(async () => {
      wait(300);
      await buildQueued();
      await webhook(SIBLING + 1, "matrix", ["self-hosted", LABEL]);
      await webhook(SIBLING + 2, "other", ["depot-ubuntu-24.04"]);
      // Its webhook is late, and GitHub says when it queued.
      await webhook(SIBLING + 3, "late", [LABEL], { createdAt: START - 1_000 });
    });
    await pick.alarm();
    expect(watched()).toEqual([`takeover:${BUILD}`]);
  });

  // Jobs that name the label themselves, beside the routed one (src/routing/direct-jobs.ts).
  describe("beside a stuck job that names the label itself", () => {
    // The takeover of `id` finds its job still queued, and GitHub hands it that job.
    async function takeOver(id: number, name: string, needs: object) {
      github.workflowJobRunner.mockResolvedValue({ status: "queued", runnerName: null });
      runner.claim.mockResolvedValue({ message: { jobDisplayName: name, contextData: { needs } } });
      runner.complete.mockReset();
      const { state, object } = takeover(`takeover:${id}`);
      vi.setSystemTime(Math.max(Date.now(), state.alarm()!));
      await object.alarm();
      return state;
    }
    const said = () => runner.complete.mock.lastCall![2].error as string;
    const text = (k: string, v: string) => ({ k, v });
    const relayNeeded = {
      t: 2,
      d: [
        {
          k: "relay",
          v: {
            t: 2,
            d: [
              text("result", "success"),
              { k: "outputs", v: { t: 2, d: [text("runner", LABEL)] } },
            ],
          },
        },
      ],
    };

    test("moves with the relay, and the other is re-run by itself", async () => {
      await relayQueued();
      wait(1_500);
      // Both queue after the answer, so only their own messages tell them apart.
      runner.complete.mockImplementationOnce(async () => {
        wait(700);
        await buildQueued();
        await webhook(SIBLING, "test", [LABEL]);
      });
      await pick.alarm();
      expect(watched().sort()).toEqual([`takeover:${BUILD}`, `takeover:${SIBLING}`]);

      const sibling = await takeOver(SIBLING, "test", { t: 2 });
      expect(said()).toContain("took this job by mistake");
      expect(sibling.data.get("direct")).toBe(true);
      expect(sibling.data.get("relay")).toBeUndefined();
      expect(sibling.data.get("phase")).toBe("rerun");
      expect(providerMissed).not.toHaveBeenCalled();

      const build = await takeOver(BUILD, "build", relayNeeded);
      expect(said()).toContain("is re-running the relay to pick another runner");
      expect(build.data.get("relay")).toBe(RELAY);
      expect(providerMissed).toHaveBeenCalledOnce();
    });

    test("leaves the other queued when it's from before the relay, however late its webhook", async () => {
      await relayQueued();
      wait(1_500);
      runner.complete.mockImplementationOnce(async () => {
        wait(700);
        await buildQueued();
      });
      await pick.alarm();
      expect(watched()).toEqual([`takeover:${BUILD}`]);
      // By now the run has a decision for the label, so its webhook starts a watch.
      expect(await webhook(SIBLING, "test", [LABEL], { createdAt: START - 1_000 })).toMatchObject({
        watched: true,
      });
      await takeOver(SIBLING, "test", { t: 2 });
      expect(runner.complete).not.toHaveBeenCalled();
      expect(providerMissed).not.toHaveBeenCalled();
    });
  });

  test("isn't watched once it started", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => {
      await buildQueued();
      await buildQueued({ action: "in_progress", runnerName: "gbx-1" });
      // A late queued webhook doesn't take it back.
      await buildQueued();
    });
    await pick.alarm();
    expect(await decisions()).toHaveLength(1);
    expect(watched()).toEqual([]);
  });

  test("is left to its runner when only GitHub knows it started", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => void (await buildQueued()));
    await pick.alarm();
    github.workflowJobRunner.mockResolvedValue({ status: "in_progress", runnerName: "gbx-1" });
    const { state, object } = takeover(`takeover:${BUILD}`);
    vi.setSystemTime(state.alarm()!);
    await object.alarm();
    expect(runner.complete).toHaveBeenCalledTimes(1);
    expect(state.data.get("phase")).toBe("takeover");
  });

  test("is watched once the database takes the decision again", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => {
      refused = /^insert into "route_decision"/;
      await buildQueued();
    });
    await pick.alarm();
    await nextAlarm();
    expect(await decisions()).toEqual([]);
    expect(watched()).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
    // Its relay is done, so the sweep has nothing to keep.
    expect(await pick.active()).toBe(false);

    refused = null;
    await nextAlarm();
    expect(await decisions()).toEqual([{ runner: LABEL }]);
    expect(watched()).toEqual([`takeover:${BUILD}`]);
    expect(relay.alarm()).toBeNull();
    // Only the answer that was given counts: nothing was picked or answered again.
    expect(route).toHaveBeenCalledTimes(1);
    expect(runner.complete).toHaveBeenCalledTimes(1);
  });

  test("keeps the decision once, with its relay, when a later part fails", async () => {
    await relayQueued();
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => void (await buildQueued()));
    refused = /route_decision_relay/;
    await pick.alarm();
    refused = null;
    starts.mockImplementationOnce(() => {
      throw new Error("Network connection lost.");
    });
    await nextAlarm();
    expect(watched()).toEqual([]);
    await nextAlarm();
    expect(watched()).toEqual([`takeover:${BUILD}`]);
    expect(await decisions()).toHaveLength(1);
    const { results } = await env.DB.prepare("select job from route_decision_relay").all();
    expect(results).toEqual([{ job: "relay-build" }]);
  });

  test("is watched when it's a re-run of the run's failed jobs before the decision is kept", async () => {
    await relayQueued();
    refused = /^insert into "route_decision"/;
    await pick.alarm();
    wait(10_000);
    await buildQueued({ runAttempt: 2 });
    refused = null;
    await nextAlarm();
    expect(starts).toHaveBeenCalledWith(
      `takeover:${BUILD}`,
      expect.objectContaining({ runAttempt: 2 }),
    );
  });

  describe("when the pick runner can't tell whether GitHub took the answer", () => {
    // A deploy stops the object before the answer comes back, and a new one has only its storage.
    async function cutOff() {
      await relayQueued();
      wait(1_500);
      await new Promise<void>((resolve) => {
        runner.complete.mockImplementationOnce(async () => {
          await buildQueued();
          resolve();
          return new Promise(() => {});
        });
        void pick.alarm();
      });
      pick = new PickRunner(relay.ctx as never, env);
    }
    const relayIs = (status: string, conclusion: string | null) =>
      github.workflowJobState.mockResolvedValue({ status, conclusion });

    test("is watched when it did", async () => {
      await cutOff();
      relayIs("completed", "success");
      await nextAlarm();
      expect(github.workflowJobState).toHaveBeenCalledWith("ghs_test", "acme/app", RELAY);
      expect(await decisions()).toEqual([{ runner: LABEL }]);
      expect(watched()).toEqual([`takeover:${BUILD}`]);
      expect(relay.alarm()).toBeNull();
    });

    test("is watched when the call timed out after GitHub took it", async () => {
      await relayQueued();
      wait(1_500);
      runner.complete.mockImplementationOnce(async () => {
        await buildQueued();
        throw new DOMException("The operation timed out", "TimeoutError");
      });
      await pick.alarm();
      relayIs("completed", "success");
      while (relay.alarm() !== null) await nextAlarm();
      expect(await decisions()).toHaveLength(1);
      expect(watched()).toEqual([`takeover:${BUILD}`]);
    });

    test("keeps nothing when it didn't", async () => {
      await cutOff();
      relayIs("in_progress", null);
      await nextAlarm();
      expect(relay.alarm()).toBeGreaterThan(Date.now());
      relayIs("completed", "failure");
      await nextAlarm();
      expect(await decisions()).toEqual([]);
      expect(watched()).toEqual([]);
      expect(relay.alarm()).toBeNull();
    });
  });

  test("is found on GitHub when the relay's own webhook hasn't come", async () => {
    // The runner took another relay than the one it was started for.
    await relayQueued();
    await env.DB.prepare("delete from workflow_job").run();
    claims(RELAY + 100);
    wait(1_500);
    runner.complete.mockImplementationOnce(async () => {
      wait(700);
      await buildQueued();
    });
    const listed = { name: "build", run_attempt: 1, workflow_name: "CI", labels: [LABEL] };
    github.attemptJobs.mockImplementation(async () => [
      { ...listed, id: BUILD, status: "queued", created_at: new Date().toISOString() },
      { ...listed, id: SIBLING, status: "queued", created_at: new Date(START).toISOString() },
      { ...listed, id: SIBLING + 1, status: "in_progress", created_at: new Date().toISOString() },
    ]);
    await pick.alarm();
    expect(github.attemptJobs).toHaveBeenCalledWith("ghs_test", "acme/app", RUN, 1);
    expect(watched()).toEqual([`takeover:${BUILD}`]);
  });

  test("doesn't bring the next runner forward, or lose it", async () => {
    await relayQueued();
    wait(1_500);
    // The runner took another relay, so its own needs one more.
    claims(RELAY + 100);
    refused = /^insert into "route_decision"/;
    await pick.alarm();
    const next = relay.data.get("workAt") as number;
    expect(relay.alarm()).toBe(next);
    // GitHub's limit holds that runner for longer than the decision waits.
    await relay.ctx.storage.put("workAt", Date.now() + 60 * 60_000);
    runner.claim.mockClear();
    refused = null;
    vi.setSystemTime(Date.now() + 60_000);
    await pick.alarm();
    expect(await decisions()).toHaveLength(1);
    expect(runner.claim).not.toHaveBeenCalled();
    expect(relay.data.get("work")).toMatchObject({ jobId: RELAY });
    expect(relay.alarm()).toBe(relay.data.get("workAt"));
  });

  test("stops trying after the day GitHub keeps a job queued", async () => {
    await relayQueued();
    refused = /^insert into "route_decision"/;
    await pick.alarm();
    let tries = 0;
    while (relay.alarm() !== null && tries < 500) {
      await nextAlarm();
      tries++;
    }
    expect(Date.now() - START).toBeGreaterThanOrEqual(HANDOFF_WINDOW_MS);
    expect(Date.now() - START).toBeLessThan(HANDOFF_WINDOW_MS + 16 * 60_000);
    expect(tries).toBeLessThan(120);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  test("answers the relay even when its storage fails", async () => {
    await relayQueued();
    const put = relay.ctx.storage.put;
    relay.ctx.storage.put = async (key, value) => {
      if (String(key).startsWith("handoff")) throw new Error("storage failed");
      return put(key, value);
    };
    await pick.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "succeeded", {
      outputs: { runner: LABEL },
    });
    expect(await decisions()).toHaveLength(1);
  });
});

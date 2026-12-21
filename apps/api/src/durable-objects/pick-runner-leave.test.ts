import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTestEnv } from "../testing.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { memoryState } from "./test-state.ts";

// PickRunners against a fake GitHub that hands any queued relay to any waiting runner, as GitHub
// does: the runner started for a relay is often not the one that answers it. Timers are fake, so
// minutes of waiting run in milliseconds.

const SECOND = 1000;
const MINUTE = 60 * SECOND;

interface Relay {
  id: number;
  state: "queued" | "sent" | "cancelled" | "answered";
  answers: number;
  sentTo?: number;
}
interface Runner {
  id: number;
  registered: boolean;
  relay?: Relay;
  receive?: (relay: Relay) => void;
}

interface Rules {
  /** How long a job takes to reach the runner GitHub chose. */
  sendMs: () => number;
  /** How long GitHub takes to remove a runner. */
  removeMs: () => number;
  /** How long a status change takes to reach our database, or null for a lost webhook. */
  webhookMs: () => number | null;
  /** Whether GitHub refuses to remove a runner it has just sent a job. */
  refusesBusy: boolean;
}

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class FakeGitHub {
  relays = new Map<number, Relay>();
  runners = new Map<number, Runner>();
  /** Runners removed while a job was on its way to them. */
  removedWithJob = 0;
  constructor(
    private env: Env,
    private rules: Rules,
  ) {}

  async queue(id: number) {
    const relay: Relay = { id, state: "queued", answers: 0 };
    this.relays.set(id, relay);
    await createDb(this.env.DB)
      .insert(schema.workflowJob)
      .values({
        id,
        installationId: 7,
        repositoryId: 1,
        repositoryFullName: "acme/app",
        runId: id,
        runAttempt: 1,
        kind: "pick",
        name: "relay",
        labels: ["relayrunner"],
        headSha: "abc",
        status: "queued",
        githubCreatedAt: new Date(),
      });
    this.match();
  }

  cancel(id: number) {
    const relay = this.relays.get(id)!;
    if (relay.state !== "queued") return;
    relay.state = "cancelled";
    this.webhook(id, "completed");
  }

  private webhook(id: number, status: string) {
    const ms = this.rules.webhookMs();
    if (ms === null) return;
    void later(ms).then(() =>
      this.env.DB.prepare("update workflow_job set status = ? where id = ?").bind(status, id).run(),
    );
  }

  private match() {
    for (const relay of this.relays.values()) {
      if (relay.state !== "queued") continue;
      const runner = [...this.runners.values()].find((r) => r.registered && r.receive && !r.relay);
      if (!runner) return;
      runner.relay = relay;
      relay.state = "sent";
      relay.sentTo = runner.id;
      void later(this.rules.sendMs()).then(() => runner.receive?.(relay));
      // A job its runner never takes goes back in the queue.
      void later(MINUTE).then(() => {
        if (relay.state !== "sent" || relay.sentTo !== runner.id) return;
        relay.state = "queued";
        this.match();
      });
    }
  }

  register() {
    const id = this.runners.size + 1;
    this.runners.set(id, { id, registered: true });
    return id;
  }

  async remove(id: number) {
    await later(this.rules.removeMs());
    const runner = this.runners.get(id)!;
    if (runner.relay && runner.relay.state === "sent" && runner.registered) {
      if (this.rules.refusesBusy) throw new Error("Runner is currently running a job (422)");
      this.removedWithJob++;
    }
    runner.registered = false;
  }

  poll(id: number, signal: AbortSignal) {
    const runner = this.runners.get(id)!;
    return new Promise<Relay>((resolve, reject) => {
      runner.receive = resolve;
      signal.addEventListener("abort", () => {
        runner.receive = undefined;
        reject(signal.reason);
      });
      if (runner.relay?.state === "sent") resolve(runner.relay);
      else this.match();
    });
  }

  claim(relay: Relay) {
    if (relay.state !== "sent") throw new Error("The job is no longer available.");
    this.webhook(relay.id, "in_progress");
    relay.state = "answered";
    relay.answers++;
  }
}

const world = vi.hoisted(() => ({ github: undefined as unknown }));
const github = () => world.github as FakeGitHub;

vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/installations.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/installations.ts")>()),
  installationRunnerScope: async () => ({ kind: "repo", repo: "acme/app" }),
}));
vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobState: async (_token: string, _repo: string, id: number) => {
    const state = github().relays.get(id)!.state;
    const status = state === "queued" || state === "sent" ? "queued" : "completed";
    return { status, conclusion: null, runnerName: null, startedAt: null, completedAt: null };
  },
}));
vi.mock("../routing/repo-runner.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/repo-runner.ts")>()),
  mintRepoFirst: async () => {
    const runnerId = github().register();
    return {
      jit: { runnerId, labels: ["relayrunner"], encodedJitConfig: String(runnerId) },
      scope: { kind: "repo", repo: "acme/app" },
    };
  },
}));
vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: (_token: string, _scope: unknown, id: number) => github().remove(id),
}));
vi.mock("../routing/runner-protocol.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/runner-protocol.ts")>()),
  latestRunnerVersion: async () => "2.0.0",
  decodeJitConfig: (encoded: string) => Number(encoded),
  RunnerClient: class {
    constructor(private id: number) {}
    async openSession() {}
    async closeSession() {}
    async complete() {}
    poll(signal: AbortSignal) {
      return github().poll(this.id, signal);
    }
    async claim(relay: Relay) {
      github().claim(relay);
      // The job's `job` context, in the runner protocol's encoding, with its own id.
      const context = { t: 2, d: [{ k: "check_run_id", v: String(relay.id) }] };
      return { message: { steps: [], contextData: { job: context }, jobDisplayName: "relay" } };
    }
  },
}));

const { PickRunner } = await import("./pick-runner.ts");

interface Finished {
  jobId: number;
  result: string;
  next?: string;
  claimed?: string;
  durationMs: number;
}

/** Runs the PickRunner of each relay, firing its alarms when they're due. */
async function startPick(env: Env, jobId: number, workspaceId: string | undefined = "w1") {
  const state = memoryState();
  const pick = new PickRunner(state.ctx as never, env);
  await pick.start({ jobId, installationId: 7, repo: "acme/app", workspaceId });
  void (async () => {
    for (let at = state.alarm(); at !== null; at = state.alarm()) {
      await state.ctx.storage.deleteAlarm();
      await later(Math.max(0, at - Date.now()));
      await pick.alarm();
    }
  })();
}

const PROMPT: Rules = {
  sendMs: () => 100,
  removeMs: () => 200,
  webhookMs: () => 1500,
  refusesBusy: true,
};

describe("a pick runner whose own relay is gone", () => {
  let finished: Finished[];
  let env: Env;

  async function setup(rules: Partial<Rules> = {}, flag: "on" | "off" = "on") {
    env = await createTestEnv({ env: { FLAGS: undefined, FLAGS_ALL_ON: flag } as Partial<Env> });
    // Only the relays' own rows matter here.
    await env.DB.prepare("pragma foreign_keys = off").run();
    world.github = new FakeGitHub(env, { ...PROMPT, ...rules });
    finished = [];
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const last = (jobId: number) => finished.findLast((line) => line.jobId === jobId);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    for (const level of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        const entry = typeof line === "string" ? JSON.parse(line) : line;
        if (entry?.event === "pick.finished") finished.push(entry);
      });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Two relays queue together and one is cancelled before a runner reaches it.
  async function cancelFirst() {
    await github().queue(1);
    github().cancel(1);
    await startPick(env, 1);
  }

  test("stops at its next check when its relay was cancelled", async () => {
    await setup();
    await cancelFirst();
    await pass(5 * MINUTE);
    expect(finished).toHaveLength(1);
    expect(last(1)).toMatchObject({ result: "left_over", next: "done" });
    expect(last(1)!.durationMs).toBeLessThan(20 * SECOND);
    expect([...github().runners.values()].every((runner) => !runner.registered)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("waits its 4 minutes with the flag off", async () => {
    await setup({}, "off");
    await cancelFirst();
    await pass(6 * MINUTE);
    expect(last(1)).toMatchObject({ result: "no-job", next: "done" });
    expect(last(1)!.durationMs).toBeGreaterThanOrEqual(4 * MINUTE);
  });

  test("waits on when no webhook says its relay is gone", async () => {
    await setup({ webhookMs: () => null });
    await cancelFirst();
    await pass(3 * MINUTE);
    expect(finished).toEqual([]);
  });

  test("waits on when the database can't answer, and stops once it can", async () => {
    await setup();
    await cancelFirst();
    await pass(10 * SECOND);
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = () => {
      throw new Error("D1 DB is overloaded.");
    };
    await pass(MINUTE);
    expect(finished).toEqual([]);
    env.DB.prepare = prepare;
    await pass(20 * SECOND);
    expect(last(1)).toMatchObject({ result: "left_over", next: "done" });
  });

  test("answers a relay GitHub sent it while it was leaving", async () => {
    // Relay 2 is sent to runner 1 just before the check at 15 seconds, and takes 2 seconds to
    // arrive, so GitHub is asked to remove a runner that has a job.
    await setup({ sendMs: () => 2 * SECOND });
    await cancelFirst();
    await pass(14 * SECOND);
    await github().queue(2);
    await pass(5 * SECOND);
    expect(github().relays.get(2)).toMatchObject({ state: "answered", sentTo: 1 });
    expect(last(1)).toMatchObject({ claimed: "other" });
  });

  test("stays for as long as it takes when GitHub refuses to remove it", async () => {
    await setup({ sendMs: () => 8 * SECOND });
    await cancelFirst();
    await pass(14 * SECOND);
    await github().queue(2);
    await pass(10 * SECOND);
    expect(github().relays.get(2)).toMatchObject({ state: "answered", sentTo: 1 });
  });

  test("answers a relay already on its way when GitHub removed the runner anyway", async () => {
    await setup({ sendMs: () => 2 * SECOND, refusesBusy: false });
    await cancelFirst();
    await pass(14 * SECOND);
    await github().queue(2);
    await pass(5 * SECOND);
    expect(github().removedWithJob).toBe(1);
    expect(github().relays.get(2)).toMatchObject({ state: "answered", sentTo: 1 });
  });

  test("keeps waiting for a relay that is still queued", async () => {
    await setup();
    await startPickWithoutOffer(1);
    await pass(3 * MINUTE);
    expect(finished).toEqual([]);
  });

  // A relay GitHub hasn't offered to anyone: its row says queued.
  async function startPickWithoutOffer(id: number) {
    await github().queue(id);
    github().relays.get(id)!.state = "sent";
    await startPick(env, id);
  }

  // Bursts of relays, some cancelled, with slow and lost webhooks and jobs sent while runners
  // leave. Whatever the order, every relay that isn't cancelled is answered exactly once.
  function random(seed: number) {
    return () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
  }
  async function busyRepo(seed: number, flag: "on" | "off") {
    const next = random(seed);
    const upTo = (ms: number) => Math.floor(next() * ms);
    await setup(
      {
        sendMs: () => upTo(4 * SECOND),
        removeMs: () => upTo(1.5 * SECOND),
        webhookMs: () => (next() < 0.05 ? null : upTo(12 * SECOND)),
        refusesBusy: seed % 2 === 0,
      },
      flag,
    );
    for (let id = 1; id <= 14; id++) {
      await github().queue(id);
      if (next() < 0.3) void later(upTo(3 * SECOND)).then(() => github().cancel(id));
      void later(upTo(3 * SECOND)).then(() => startPick(env, id));
      await pass(next() < 0.5 ? upTo(2 * SECOND) : upTo(40 * SECOND));
    }
    await pass(20 * MINUTE);
    const relays = [...github().relays.values()];
    return {
      unanswered: relays.filter((r) => r.state === "queued" || r.state === "sent").map((r) => r.id),
      twice: relays.filter((r) => r.answers > 1).map((r) => r.id),
      registered: [...github().runners.values()].filter((r) => r.registered && !r.relay).length,
      busyMs: finished.reduce((sum, line) => sum + line.durationMs, 0),
      leftOver: finished.filter((line) => line.result === "left_over").length,
      removedWithJob: github().removedWithJob,
    };
  }

  test("every relay in a busy repo is answered once, in less runner time", async () => {
    const total = { on: 0, off: 0, leftOver: 0, removedWithJob: 0 };
    for (let seed = 1; seed <= 6; seed++) {
      for (const flag of ["on", "off"] as const) {
        const { busyMs, leftOver, removedWithJob, ...end } = await busyRepo(seed, flag);
        expect(end, `seed ${seed}, flag ${flag}`).toEqual({
          unanswered: [],
          twice: [],
          registered: 0,
        });
        total[flag] += busyMs;
        total.leftOver += leftOver;
        if (flag === "on") total.removedWithJob += removedWithJob;
      }
    }
    expect(total.leftOver).toBeGreaterThan(0);
    expect(total.on).toBeLessThan(total.off * 0.6);
  });
});

// What happens to a job when its machine's MachineLink restarts while it registers the job's runner.
// The Router, MachineLink and webhook consumer are the real ones. GitHub and the CLI are small
// models that keep state, so each test can say whether the job ran, and on how many runners.
import { AsyncLocalStorage } from "node:async_hooks";
import { relayInputs } from "@relayrunner/runner-order";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { clearListedPages } from "../github/github-api.ts";
import { createTestEnv } from "../testing.ts";
import { memoryState } from "./test-state.ts";

vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));
vi.mock("../github/workspace-token.ts", () => ({
  workspaceInstallationToken: async () => "ghs_test",
}));

const { Router } = await import("./router.ts");
const { MachineLink, STOP_WAIT_MS } = await import("./machine-link.ts");
const { LOST_GRACE_MS } = await import("../routing/stranded-jobs.ts");
const { processWebhook } = await import("../ingest/webhook-queue.ts");

const REPO = "leonel/cabal";
const JOB_ID = 42;
const RUN_ID = 5;
const never = new Promise<never>(() => {});
// The machine whose object is running, so a request to GitHub counts as one of its steps.
const running = new AsyncLocalStorage<Machine>();

interface Runner {
  id: number;
  name: string;
  label: string;
  status: "online" | "offline";
  busy: boolean;
}

// GitHub: one repo's runners and one job, queued on its route's label until a runner takes it.
function fakeGitHub() {
  const runners = new Map<number, Runner>();
  // The most runners that could take the job at once.
  let mostLive = 0;
  const job = { status: "queued", label: "", runnerId: null as number | null, starts: 0 };
  let nextId = 100;
  const deliver = () => {
    if (job.status !== "queued") return;
    const taker = [...runners.values()].find((r) => r.status === "online" && r.label === job.label);
    if (!taker) return;
    taker.busy = true;
    Object.assign(job, { status: "in_progress", runnerId: taker.id, starts: job.starts + 1 });
  };
  const answer = (body: unknown, status = 200) => Response.json(body, { status });
  const respond = (url: URL, method: string, body: string): Response => {
    const path = url.pathname.replace(`/repos/${REPO}/actions`, "");
    if (path === `/jobs/${JOB_ID}`)
      return answer({ status: job.status, runner_id: job.runnerId, runner_name: null });
    if (method === "POST" && path === "/runners/generate-jitconfig") {
      const { name, labels } = JSON.parse(body) as { name: string; labels: string[] };
      if ([...runners.values()].some((r) => r.name === name))
        return answer({ message: "Already exists" }, 409);
      const id = nextId++;
      runners.set(id, { id, name, label: labels[0]!, status: "offline", busy: false });
      return answer({ runner: { id }, encoded_jit_config: String(id) }, 201);
    }
    if (path === "/runners") {
      const name = url.searchParams.get("name");
      const listed = [...runners.values()].filter((r) => !name || r.name.includes(name));
      return answer({ total_count: listed.length, runners: listed });
    }
    const runner = runners.get(Number(path.match(/^\/runners\/(\d+)$/)?.[1]));
    if (!runner) return answer({ message: "Not Found" }, 404);
    if (method !== "DELETE") return answer(runner);
    if (runner.busy) return answer({ message: "Runner is running a job" }, 422);
    runners.delete(runner.id);
    return new Response(null, { status: 204 });
  };
  return {
    runners,
    job,
    respond,
    /** The CLI's runner process connects. One GitHub removed is turned away. */
    connect(id: number) {
      const runner = runners.get(id);
      if (!runner) return;
      runner.status = "online";
      mostLive = Math.max(
        mostLive,
        [...runners.values()].filter((r) => r.status === "online").length,
      );
      deliver();
    },
    mostLive: () => mostLive,
  };
}

type Frame = { type: string; routeId: string; jitConfig: string };

// A connected machine whose MachineLink can be restarted at any step it takes: a storage write, a
// GitHub request, a frame to the CLI or a call to the Router.
function fakeMachine(id: string, world: World) {
  const state = memoryState();
  const machine = {
    id,
    state,
    connected: true,
    // What the CLI does with a `run` frame. By default its runner connects at once.
    onRun: (frame: Frame) => world.github.connect(Number(frame.jitConfig)),
    os: "linux",
    frames: [] as Frame[],
    link: undefined as unknown as InstanceType<typeof MachineLink>,
    lifetime: undefined as unknown as { dead: boolean; died: Promise<never>; die: () => void },
    steps: 0,
    // Restarts before or after the nth step from now, and what each step was.
    restartAt: undefined as { step: number; when: "before" | "after" } | undefined,
    trail: [] as string[],
    restart() {
      machine.lifetime?.die();
      let die!: () => void;
      const died = new Promise<never>((_, reject) => {
        die = () => {
          lifetime.dead = true;
          reject(new Error("Durable Object reset because its code was updated."));
        };
      });
      died.catch(() => {});
      const lifetime = { dead: false, died, die };
      machine.lifetime = lifetime;
      const step = async <T>(name: string, act: () => T | Promise<T>): Promise<T> => {
        if (lifetime.dead) return never;
        machine.trail.push(name);
        const n = ++machine.steps;
        const due = machine.restartAt?.step === n ? machine.restartAt.when : undefined;
        if (due === "before") {
          machine.restart();
          return never;
        }
        const result = await act();
        if (due === "after") machine.restart();
        // A step that ended as the object died tells nobody.
        return lifetime.dead ? never : result;
      };
      const { storage } = state.ctx;
      const guarded = {
        ...storage,
        get: (key: string) => (lifetime.dead ? never : storage.get(key)),
        list: (options: object) => (lifetime.dead ? never : storage.list(options)),
        getAlarm: () => (lifetime.dead ? never : storage.getAlarm()),
        put: (key: string, value: unknown) => step("put", () => storage.put(key, value)),
        delete: (keys: string | string[]) => step("delete", () => storage.delete(keys)),
        setAlarm: (at: number) => step("setAlarm", () => storage.setAlarm(at)),
      };
      const socket = {
        get readyState() {
          return machine.connected ? WebSocket.OPEN : WebSocket.CLOSED;
        },
        deserializeAttachment: () => ({
          machineId: id,
          connectedAt: 0,
          lastHeardAt: Date.now(),
          hello: { os: machine.os, arch: "x64", runnerVersion: "2.330.0", hearsJobEnded: true },
        }),
        serializeAttachment() {},
        send(data: string) {
          // Synchronous, so a restart here cuts the code off at its next await.
          const n = ++machine.steps;
          const frame = JSON.parse(data) as Frame;
          machine.trail.push(`send ${frame.type}`);
          const due = machine.restartAt?.step === n ? machine.restartAt.when : undefined;
          if (due === "before") return machine.restart();
          machine.frames.push(frame);
          if (frame.type === "run") machine.onRun(frame);
          if (due === "after") machine.restart();
        },
      };
      const router = new Proxy(
        {},
        {
          get:
            (_, method: string) =>
            (...args: unknown[]) =>
              step(`router.${method}`, () => world.callRouter(method, args)),
        },
      );
      const env = {
        ...world.env,
        ROUTER: { getByName: () => router },
      } as unknown as Env;
      const ctx = {
        ...state.ctx,
        storage: guarded,
        getWebSockets: () => (machine.connected ? [socket] : []),
      };
      machine.link = new MachineLink(ctx as never, env);
      machine.step = step;
    },
    step: undefined as unknown as <T>(name: string, act: () => T | Promise<T>) => Promise<T>,
    /** A call from outside: it fails when the object restarts before it answers. */
    call(method: string, args: unknown[]): Promise<unknown> {
      const { link, lifetime } = machine;
      const methods = link as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const answer = running.run(machine, () => methods[method]!(...args));
      return Promise.race([answer, lifetime.died]);
    },
  };
  machine.restart();
  return machine;
}
type Machine = ReturnType<typeof fakeMachine>;

interface World {
  env: Env;
  github: ReturnType<typeof fakeGitHub>;
  callRouter: (method: string, args: unknown[]) => Promise<unknown>;
}

async function createWorld(machineIds = ["m1"]) {
  const testEnv = await createTestEnv();
  const now = Date.now();
  for (const sql of [
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'leonel', 'User', ?1, ?1)",
    "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
    `insert into "user" (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Leonel', 'l@example.com', true, ?1, ?1)`,
    "insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a1', '500', 'github', 'u1', ?1, ?1)",
    ...machineIds.map(
      (id) =>
        `insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, created_at, updated_at) values ('${id}', 'w1', 'u1', '${id}', 'linux', 'x64', 'hash-${id}', 'connect', 'only_me', ?1, ?1)`,
    ),
  ])
    await testEnv.DB.prepare(sql).bind(now).run();

  const github = fakeGitHub();
  const ended = vi.fn(async (_work: { reason: string }) => true);
  const machines = new Map<string, Machine>();
  const routerState = memoryState();
  const env = {
    ...testEnv,
    MACHINE_LINK: {
      getByName: (id: string) =>
        new Proxy(
          {},
          {
            get:
              (_, method: string) =>
              (...args: unknown[]) =>
                machines.get(id)!.call(method, args),
          },
        ),
    },
    STRANDED_JOB: { getByName: () => ({ start: ended }) },
  } as unknown as Env;
  const router = new Router(routerState.ctx as never, env);
  env.ROUTER = { getByName: () => router } as unknown as Env["ROUTER"];
  const world: World = {
    env,
    github,
    callRouter: (method, args) =>
      (router as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(
        ...args,
      ),
  };
  for (const id of machineIds) machines.set(id, fakeMachine(id, world));

  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const act = () => github.respond(url, method, String(init?.body));
    const machine = running.getStore();
    return machine ? machine.step(`${method} GitHub`, act) : act();
  });

  const picked = await router.route({
    workspaceId: "w1",
    installationId: 7,
    repositoryId: 1,
    repo: REPO,
    runId: RUN_ID,
    private: true,
    ...relayInputs({ machine: ["self-hosted"] }),
    startedBy: { id: 500, login: "leonel" },
    triggeredBy: { id: 500, login: "leonel" },
  });
  github.job.label = picked.runner!;
  const routeId = picked.runner!.slice(3);

  const queued: WebhookMessage = {
    event: "workflow_job",
    deliveryId: "d-1",
    action: "queued",
    installationId: 7,
    receivedAt: new Date(now).toISOString(),
    repository: { id: 1, fullName: REPO },
    job: {
      id: JOB_ID,
      runId: RUN_ID,
      runAttempt: 1,
      name: "test",
      workflowName: "CI",
      status: "queued",
      conclusion: null,
      labels: [picked.runner!],
      headBranch: "main",
      headSha: "abc",
      runnerName: null,
      createdAt: new Date(now).toISOString(),
    },
  };

  const first = machines.get(
    (routerState.data.get(`route:${routeId}`) as { machineId: string }).machineId,
  )!;
  const due = (state: ReturnType<typeof memoryState>, by: number) => {
    const at = state.alarm();
    return at !== null && at <= by ? at : undefined;
  };
  return {
    ...world,
    router,
    routerState,
    routeId,
    ended,
    // The machine the job was routed to, and all of them.
    machine: first,
    machines: [...machines.values()],
    /** GitHub delivers the job's `queued` webhook. Null when it failed, so the queue would retry. */
    deliver: () => processWebhook(env, queued).catch(() => null),
    /** Time passes: every alarm due by then runs, in order. One cut off by a restart runs again. */
    async pass(ms: number) {
      const until = Date.now() + ms;
      for (let turns = 0; ; turns++) {
        if (turns > 500) throw new Error("alarms never settled");
        const objects = [
          { state: routerState, alarm: () => router.alarm() },
          ...[...machines.values()].map((m) => ({
            state: m.state,
            alarm: () => m.call("alarm", []),
          })),
        ];
        const next = objects
          .map((o) => ({ ...o, at: due(o.state, until) }))
          .filter((o) => o.at !== undefined)
          .sort((a, b) => a.at! - b.at!)[0];
        if (!next) break;
        vi.setSystemTime(Math.max(Date.now(), next.at!));
        await next.state.ctx.storage.deleteAlarm();
        await next.alarm().catch(() => next.state.ctx.storage.setAlarm(Date.now() + 2_000));
      }
      vi.setSystemTime(until);
    },
  };
}
// How long an interrupted job may take to start: its check, and the CLI's time to stop a runner that
// may have reached it, with a margin for the Router's own polls.
const RECOVERED_WITHIN_MS = LOST_GRACE_MS + STOP_WAIT_MS + 60_000;

beforeEach(() => {
  for (const level of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  clearListedPages();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type TestWorld = Awaited<ReturnType<typeof createWorld>>;

// The job ran, once, and never had two runners that could take it.
function expectRanOnce({ github, ended }: TestWorld, note = "") {
  expect(
    { job: github.job, mostLive: github.mostLive(), ended: ended.mock.calls },
    note,
  ).toMatchObject({ job: { status: "in_progress", starts: 1 }, mostLive: 1, ended: [] });
}

// The steps the machine's object takes to hand over a job when nothing goes wrong.
let deliverySteps: string[] | undefined;
async function stepsOfDelivery() {
  if (deliverySteps) return deliverySteps;
  const world = await createWorld();
  world.machine.trail.length = 0;
  await world.deliver();
  expectRanOnce(world, "with no restart");
  return (deliverySteps = [...world.machine.trail]);
}

// A world whose job was delivered once, with the machine's object restarted at the named step.
// `starts`: whether the runners its CLI gets connect to GitHub.
async function interrupted(
  name: string,
  when: "before" | "after",
  machineIds?: string[],
  { starts = true } = {},
) {
  const steps = await stepsOfDelivery();
  expect(steps).toContain(name);
  const world = await createWorld(machineIds);
  const { machine } = world;
  if (!starts) machine.onRun = () => {};
  machine.restartAt = { step: machine.steps + steps.indexOf(name) + 1, when };
  await world.deliver();
  return world;
}

// The job's marker is the first thing stored, after its alarm. Before that nothing says the machine
// was asked, so only GitHub's webhook (which failed, so the queue delivers it again) can.
const MARKED = "put";

describe("a restart while a machine's runner is registered", () => {
  test.each([
    ["before GitHub registered the runner", "POST GitHub", "before"],
    ["after GitHub registered it, with its config lost", "POST GitHub", "after"],
    ["before the runner was sent to the CLI", "send run", "before"],
    ["after it was sent, before that was stored", "send run", "after"],
  ] as const)("%s: the job starts with no webhook redelivered", async (_, name, when) => {
    const world = await interrupted(name, when);
    await world.pass(RECOVERED_WITHIN_MS);
    expectRanOnce(world);
  });

  // Every step, not only the ones above, whether or not GitHub's webhook comes again.
  test.each(["never", "at once", "later"] as const)(
    "at any step, with the webhook redelivered %s: the job starts once",
    async (redelivered) => {
      const steps = await stepsOfDelivery();
      const marked = steps.indexOf(MARKED);
      for (const [index, name] of steps.entries())
        for (const when of ["before", "after"] as const) {
          if (
            redelivered === "never" &&
            (index < marked || (index === marked && when === "before"))
          )
            continue;
          const world = await createWorld(["m1", "m2"]);
          world.machine.restartAt = { step: world.machine.steps + index + 1, when };
          await world.deliver();
          if (redelivered === "at once") await Promise.all([world.deliver(), world.deliver()]);
          if (redelivered === "later") {
            await world.pass(30_000);
            await world.deliver();
          }
          await world.pass(RECOVERED_WITHIN_MS);
          expectRanOnce(world, `restarted ${when} step ${index} (${name})`);
        }
    },
  );

  test("at any step of handing over a job that waited in line: the job starts once", async () => {
    // Its machine was busy when the webhook came, so no webhook is left to redeliver.
    const waited = async () => {
      const world = await createWorld(["m1"]);
      world.machine.connected = false;
      await world.deliver();
      expect(world.routerState.data.has(`wait:${world.routeId}`)).toBe(true);
      world.machine.connected = true;
      world.machine.trail.length = 0;
      return world;
    };
    const clean = await waited();
    await clean.pass(15_000);
    expectRanOnce(clean, "with no restart");
    const steps = [...clean.machine.trail];
    expect(steps).toContain("send run");
    for (const [index, name] of steps.entries())
      for (const when of ["before", "after"] as const) {
        const world = await waited();
        world.machine.restartAt = { step: world.machine.steps + index + 1, when };
        await world.pass(15_000 + RECOVERED_WITHIN_MS);
        expectRanOnce(world, `restarted ${when} step ${index} (${name})`);
      }
  });

  // What the restart left: a runner the CLI got but never started, or one whose config was lost.
  test.each([
    ["send run", "before", false],
    ["send run", "after", false],
    ["POST GitHub", "before", true],
    ["POST GitHub", "after", true],
  ] as const)(
    "after %s, and again %s any step of the recovery: the job starts once",
    async (cutOffAt, when, starts) => {
      const cutOff = async () => {
        const world = await interrupted(cutOffAt, "after", ["m1", "m2"], { starts });
        world.machine.trail.length = 0;
        return world;
      };
      const clean = await cutOff();
      await clean.pass(RECOVERED_WITHIN_MS);
      expectRanOnce(clean, "with one restart");
      const steps = [...clean.machine.trail];
      expect(steps).toContain("router.requeueSent");
      for (const [index, name] of steps.entries()) {
        const world = await cutOff();
        world.machine.restartAt = { step: world.machine.steps + index + 1, when };
        await world.pass(2 * RECOVERED_WITHIN_MS);
        expectRanOnce(world, `restarted ${when} recovery step ${index} (${name})`);
      }
    },
  );

  test("a runner sent but not started in time is removed first, so it can't start late", async () => {
    const steps = await stepsOfDelivery();
    const world = await createWorld(["m1", "m2"]);
    const { machine, github } = world;
    let late: Frame | undefined;
    machine.onRun = (frame) => void (late = frame);
    machine.restartAt = { step: machine.steps + steps.indexOf("send run") + 1, when: "after" };
    await world.deliver();
    expect(late).toBeDefined();
    await world.pass(LOST_GRACE_MS);
    expectRanOnce(world);
    const other = world.machines.find((m) => m !== machine)!;
    expect(other.frames.map((frame) => frame.type)).toEqual(["run"]);
    // The first machine's CLI hears to stop its runner, and one that starts anyway is turned away.
    expect(machine.frames.map((frame) => frame.type)).toEqual(["run", "job_ended"]);
    github.connect(Number(late!.jitConfig));
    expectRanOnce(world);
  });

  test("a runner that was sent and connected keeps its job, however often it's checked", async () => {
    const world = await interrupted("send run", "after", ["m1", "m2"]);
    await Promise.all([world.deliver(), world.deliver()]);
    await world.pass(60 * 60_000);
    expectRanOnce(world);
    expect(world.machines.flatMap((m) => m.frames.map((frame) => frame.type))).toEqual(["run"]);
  });

  test("a job cancelled meanwhile isn't sent anywhere", async () => {
    const world = await interrupted("POST GitHub", "after");
    world.github.job.status = "completed";
    await world.pass(RECOVERED_WITHIN_MS);
    expect(world.machine.frames).toEqual([]);
    expect(world.ended).not.toHaveBeenCalled();
  });

  test("while GitHub is down the job is checked until it answers", async () => {
    const world = await interrupted("POST GitHub", "before");
    const { respond } = world.github;
    world.github.respond = () => Response.json({ message: "Unavailable" }, { status: 503 });
    await world.pass(10 * 60_000);
    expect(world.github.job.starts).toBe(0);
    world.github.respond = respond;
    await world.pass(RECOVERED_WITHIN_MS);
    expectRanOnce(world);
  });

  test("a removed machine's cut-off job goes to another", async () => {
    const world = await interrupted("POST GitHub", "after", ["m1", "m2"]);
    await world.env.DB.prepare("update machine set revoked_at = ?1 where id = ?2")
      .bind(Date.now(), world.machine.id)
      .run();
    await world.machine.call("revoke", []);
    await world.pass(1_000);
    expectRanOnce(world);
  });

  test("the marker an earlier version left is checked once its webhook comes again", async () => {
    for (const started of [false, true]) {
      const world = await interrupted("send run", started ? "after" : "before");
      world.machine.state.data.set(`sent:${world.routeId}`, { workspaceId: "w1", jobId: JOB_ID });
      await world.machine.state.ctx.storage.deleteAlarm();
      await world.deliver();
      await world.pass(RECOVERED_WITHIN_MS);
      expectRanOnce(world, `started: ${started}`);
    }
  });
});

test("a registration that outlasts its check gives its job up", async () => {
  const world = await createWorld(["m1", "m2"]);
  const { github } = world;
  const { respond } = github;
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => (answer = resolve));
  let first = true;
  github.respond = (url, method, body) => {
    const response = respond(url, method, body);
    if (method !== "POST" || !first) return response;
    first = false;
    return slow.then(() => response) as unknown as Response;
  };
  const delivery = world.deliver();
  await vi.waitFor(() => expect(first).toBe(false));
  await world.pass(LOST_GRACE_MS);
  expectRanOnce(world);
  answer();
  expect(await delivery).toMatchObject({ result: "already_sent" });
  await world.pass(RECOVERED_WITHIN_MS);
  expectRanOnce(world);
  expect(world.machines.flatMap((m) => m.frames)).toHaveLength(1);
  expect(github.runners.size).toBe(1);
});

describe("a machine that came back as something else", () => {
  test("a job it can't take any more goes to a machine that can", async () => {
    const world = await createWorld(["m1", "m2"]);
    const { env, machine } = world;
    machine.os = "macos";
    await env.DB.prepare("update machine set os = 'macos' where id = ?1").bind(machine.id).run();
    expect(await world.deliver()).toMatchObject({ result: "wrong_place" });
    await world.pass(RECOVERED_WITHIN_MS);
    expectRanOnce(world);
  });
});

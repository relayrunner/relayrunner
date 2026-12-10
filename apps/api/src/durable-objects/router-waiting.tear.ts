// Tear model of the Router's waiting line (Router.drain): jobs routed to a full machine wait, their
// queued webhooks say which job each is, and drain hands each to the machine once a slot frees.
// Drains overlap: every relay, claim and alarm runs one. Run with `pnpm test:tear`.
import "./tear-preload.ts";
import { relayInputs } from "@relayrunner/runner-order";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { inputGate, slowD1 } from "./tear-workerd.ts";

const { Router } = await import("./router.ts");
const { createTestEnv } = await import("../testing.ts");
const { memoryState } = await import("./test-state.ts");

type Act =
  | { op: "relay" }
  | { op: "queued"; route: number }
  | { op: "started" }
  | { op: "finish" }
  | { op: "alarm" };
type Reply = { runId: number } | null;
interface Snap {
  waiting: string[];
  routes: { id: string; jobId?: number }[];
  running: number[];
  holds: number;
  sent: { routeId: string; jobId: number }[];
  ended: number[];
}
interface State {
  routes: { runId: number; queued: boolean }[];
}

const SLOTS = 2;
const jobIdOf = (runId: number) => 1000 + runId;

type Machine = {
  running: Set<number>;
  // Sent routes whose job hasn't told the Router it started yet.
  starting: string[];
  holds: Set<string>;
  sent: { routeId: string; jobId: number }[];
};

type App = {
  router: InstanceType<typeof Router>;
  machine: Machine;
  ended: number[];
  data: Map<string, unknown>;
  gate: ReturnType<typeof inputGate>;
  runId: number;
  // Route ids by the order their relays were answered: ids are random, so actions name the index.
  routeIds: string[];
};

const owner = { id: 500, login: "dev" };
const job = (runId: number) => ({
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 1,
  repo: "dev/app",
  runId,
  private: true,
  ...relayInputs({ machine: ["self-hosted"] }),
  startedBy: owner,
  triggeredBy: owner,
});

// One connected machine with SLOTS slots: a hold takes a slot until its job is sent (MachineLink).
function machineLink(machine: Machine, io: () => Promise<void>) {
  const send = (route: { id: string; jobId?: number }) => {
    machine.holds.delete(route.id);
    if (machine.sent.some((s) => s.routeId === route.id && s.jobId === route.jobId))
      return "already_sent";
    machine.sent.push({ routeId: route.id, jobId: route.jobId! });
    machine.running.add(route.jobId!);
    machine.starting.push(route.id);
    return "sent";
  };
  const link = {
    status: async () => {
      await io();
      const running = machine.running.size;
      return {
        online: true,
        state: running + machine.holds.size >= SLOTS ? "busy" : "idle",
        connectedAt: 0,
        slots: SLOTS,
        running,
      };
    },
    reserve: async ({ routeId }: { routeId: string }) => {
      await io();
      if (machine.running.size + machine.holds.size >= SLOTS) return false;
      machine.holds.add(routeId);
      return true;
    },
    run: async ({ route }: { route: { id: string; jobId?: number } }) => {
      await io();
      return send(route);
    },
    dropHold: async (routeId: string) => {
      await io();
      machine.holds.delete(routeId);
    },
    setWaiting: async () => io(),
    spilled: async () => io(),
  };
  return { link, send };
}

async function act(app: App, a: Act): Promise<Reply> {
  await app.gate.open();
  if (a.op === "relay") {
    const runId = ++app.runId;
    const decision = await app.router.route(job(runId));
    if (!decision.runner?.startsWith("rr-")) return null;
    app.routeIds[runId - 1] = decision.runner.slice(3);
    return { runId };
  }
  if (a.op === "queued") {
    const runId = a.route + 1;
    const claimed = await app.router.claim(app.routeIds[a.route]!, {
      jobId: jobIdOf(runId),
      repositoryId: 1,
      runId,
    });
    // A route a machine already holds: the webhook sends the job to it (src/ingest).
    if (claimed && claimed !== "waiting") {
      await app.gate.io();
      dispatch.get(app)!(claimed);
    }
    return null;
  }
  // The machine says a sent job started (MachineLink), which ends its route's hold.
  if (a.op === "started") {
    const routeId = app.machine.starting.shift();
    if (routeId) await app.router.release(routeId);
    return null;
  }
  if (a.op === "finish") {
    const [first] = app.machine.running;
    if (first !== undefined) app.machine.running.delete(first);
    return null;
  }
  await app.router.alarm();
  return null;
}

const dispatch = new WeakMap<App, (route: { id: string; jobId?: number }) => void>();

const router = host<App, Act, Reply, Snap>({
  async open() {
    const env = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'dev', 'User', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
      "insert into user (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Dev', 'dev@example.com', 1, ?1, ?1)",
      "insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a1', '500', 'github', 'u1', ?1, ?1)",
      "insert into machine (id, workspace_id, user_id, name, os, arch, token_hash, source, sharing, created_at, updated_at) values ('m1', 'w1', 'u1', 'ci', 'linux', 'x64', 'hash', 'connect', 'only_me', ?1, ?1)",
    ])
      await env.DB.prepare(sql).bind(now).run();
    const gate = inputGate();
    const machine: Machine = { running: new Set(), starting: [], holds: new Set(), sent: [] };
    const { link, send } = machineLink(machine, gate.io);
    const ended: number[] = [];
    const state = memoryState();
    const ctx = { ...state.ctx, blockConcurrencyWhile: gate.blockConcurrencyWhile };
    const app: App = {
      router: new Router(
        ctx as never,
        {
          ...env,
          DB: slowD1(env.DB, gate.io),
          MACHINE_LINK: { getByName: () => link },
          STRANDED_JOB: {
            getByName: () => ({
              start: async ({ jobId }: { jobId: number }) => {
                await gate.io();
                ended.push(jobId);
              },
            }),
          },
        } as never,
      ),
      machine,
      ended,
      data: state.data,
      gate,
      runId: 0,
      routeIds: [],
    };
    dispatch.set(app, (route) => send(route));
    return app;
  },
  act,
  // Each action starts once the one before it is waiting on I/O, as workerd would deliver them.
  async round(app, actions) {
    const replies: Promise<Reply>[] = [];
    for (const a of actions) {
      replies.push(act(app, a));
      await app.gate.io();
    }
    return Promise.all(replies);
  },
  observe(app) {
    const keys = [...app.data.keys()];
    return {
      waiting: keys.filter((k) => k.startsWith("wait:")).map((k) => k.slice(5)),
      routes: [...app.data]
        .filter(([k]) => k.startsWith("route:"))
        .map(([, r]) => {
          const route = r as { id: string; jobId?: number };
          return { id: route.id, ...(route.jobId !== undefined && { jobId: route.jobId }) };
        }),
      running: [...app.machine.running],
      holds: app.machine.holds.size,
      sent: app.machine.sent,
      ended: app.ended,
    };
  },
});

export default test<Act, State, { router: typeof router }>({
  id: "router-waiting-line",
  maxSteps: 12,
  concurrency: 3,
  hosts: { router },
  state: () => ({ routes: [] }),
  choices(w): Choice<Act>[] {
    return [
      choice<Act>({ op: "relay" }, 3),
      ...w.state.routes.flatMap((r) =>
        r.queued ? [] : [choice<Act>({ op: "queued", route: r.runId - 1 }, 2)],
      ),
      choice<Act>({ op: "started" }),
      choice<Act>({ op: "finish" }),
      choice<Act>({ op: "alarm" }, 2),
    ];
  },
  act(w, a) {
    if (a.op === "queued") w.state.routes.find((r) => r.runId === a.route + 1)!.queued = true;
    w.hosts.router.send(a);
  },
  reply(w, _sent, reply) {
    const r = reply as Reply;
    if (r) w.state.routes.push({ ...r, queued: false });
  },
  check(w) {
    const snap = w.snapshots.router;
    const routed = new Set(snap.routes.map((r) => r.id));
    expect(
      snap.waiting.filter((id) => routed.has(id)),
      "waiting-or-routed-not-both",
    ).toEqual([]);
    const jobs = snap.sent.map((s) => s.jobId);
    expect(
      jobs.filter((id, i) => jobs.indexOf(id) !== i),
      "each-job-sent-once",
    ).toEqual([]);
    expect(snap.running.length + snap.holds <= SLOTS, "within-slots").toEqual(true);
    for (const { routeId, jobId } of snap.sent) {
      const route = snap.routes.find((r) => r.id === routeId);
      if (route) expect(route.jobId, "sent-route-keeps-its-job").toEqual(jobId);
    }
    expect(
      snap.ended.filter((id) => jobs.includes(id)),
      "sent-job-never-ended",
    ).toEqual([]);
  },
});

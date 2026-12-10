// Tear model of the Router's relay counting (src/routing/usage-limits.ts): every relay counts once
// against the workspace's limits and the monthly meter, and every routed job once in monthRouted,
// however relays overlap. Run with `pnpm test:tear`.
//
// Workerd delivers a second call to a Durable Object only while the first waits on I/O that isn't
// its own storage, so a round starts its first relay, lets D1 take a turn, then starts the next.
// D1 answers after a macrotask, like a real round trip; storage stays in memory, like the DO's.
import { relayInputs } from "@relayrunner/runner-order";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";

// Tear runs this file in Bun, where only workerd's `cloudflare:workers` is missing: give it the
// same stand-in Vitest uses (vitest.config.ts).
declare const Bun: {
  plugin(plugin: {
    name: string;
    setup(build: {
      module(id: string, load: () => Promise<{ exports: object; loader: "object" }>): void;
    }): void;
  }): void;
};
Bun.plugin({
  name: "cloudflare-workers",
  setup(build) {
    build.module("cloudflare:workers", async () => ({
      exports: await import("../../../../tests/cloudflare-workers.ts"),
      loader: "object",
    }));
  },
});

const { Router } = await import("./router.ts");
const { createTestEnv } = await import("../testing.ts");
const { memoryState } = await import("./test-state.ts");

type Act = { op: "relay" } | { op: "expire" } | { op: "evict" };
type Reply = { routed: boolean } | null;
interface Snap {
  dayCount: number;
  monthCount: number;
  monthRouted: number;
}
interface State {
  relays: number;
  routed: number;
}

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// D1 that answers after a macrotask, so other calls can run while a query is out.
function slowD1(db: D1Database): D1Database {
  const statement = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === "bind")
          return (...args: unknown[]) => statement((value as Function).apply(target, args));
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await turn();
          return (value as Function).apply(target, args);
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === "prepare") return (sql: string) => statement(target.prepare(sql));
      if (key === "batch")
        return async (list: D1PreparedStatement[]) => {
          await turn();
          return target.batch(list);
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type App = { router: InstanceType<typeof Router>; reopen: () => void };

const job = (runId: number) => ({
  workspaceId: "w1",
  installationId: 7,
  repositoryId: 1,
  repo: "acme/app",
  runId,
  private: true,
  ...relayInputs({ github: ["ubuntu-latest"] }),
  startedBy: { id: 500, login: "dev" },
  triggeredBy: { id: 500, login: "dev" },
});

let runId = 0;
const act = async (app: App, a: Act): Promise<Reply> => {
  if (a.op === "expire") (app.router as unknown as { limits: { clear(): void } }).limits.clear();
  if (a.op === "evict") app.reopen();
  if (a.op !== "relay") return null;
  const decision = await app.router.route(job(++runId));
  return { routed: decision.runner !== null };
};

const router = host<App, Act, Reply, Snap>({
  async open() {
    const env = await createTestEnv();
    const now = Date.now();
    for (const sql of [
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'acme', 'Organization', ?1, ?1)",
      "insert into workspace (id, installation_id, name, slug, created_at) values ('w1', 7, 'W', 'w', ?1)",
    ])
      await env.DB.prepare(sql).bind(now).run();
    const live = { ...env, DB: slowD1(env.DB) };
    const state = memoryState();
    const app: App = {
      router: new Router(state.ctx as never, live),
      // A new instance over the same storage, as after the runtime evicts the object.
      reopen: () => (app.router = new Router(state.ctx as never, live)),
    };
    return app;
  },
  act,
  // The first action starts at once; each next one once D1 had a turn. The runtime only evicts an
  // idle object, so an eviction waits for the round's relays.
  async round(app, actions) {
    const replies: Promise<Reply>[] = [];
    for (const a of actions) {
      if (a.op === "evict") continue;
      replies.push(act(app, a));
      await turn();
    }
    const done = await Promise.all(replies);
    if (actions.some((a) => a.op === "evict")) app.reopen();
    let next = 0;
    return actions.map((a) => (a.op === "evict" ? null : done[next++]!));
  },
  async observe(app) {
    const count = await app.router.usage();
    return {
      dayCount: count?.dayCount ?? 0,
      monthCount: count?.monthCount ?? 0,
      monthRouted: count?.monthRouted ?? 0,
    };
  },
});

export default test<Act, State, { router: typeof router }>({
  id: "router-relay-count",
  maxSteps: 10,
  concurrency: 3,
  hosts: { router },
  state: () => ({ relays: 0, routed: 0 }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "relay" }, 4),
      choice<Act>({ op: "expire" }),
      choice<Act>({ op: "evict" }),
    ];
  },
  act(w, a) {
    if (a.op === "relay") w.state.relays += 1;
    w.hosts.router.send(a);
  },
  reply(w, _sent, reply) {
    if ((reply as Reply)?.routed) w.state.routed += 1;
  },
  check(w) {
    const snap = w.snapshots.router;
    expect(snap.dayCount, "every-relay-counted-today").toEqual(w.state.relays);
    expect(snap.monthCount, "every-relay-counted-this-month").toEqual(w.state.relays);
    expect(snap.monthRouted, "every-routed-job-counted").toEqual(w.state.routed);
  },
});

// Checks the real Router against RunnerPick.tla. Each scenario sets up machines and hosted
// providers, runs one real pick through the Router and MachineLink Durable Objects, records the
// walk as a trace in the model's terms, and asks everystate whether the model allows that run
// (trace conformance). GitHub and a machine's live socket are the only stand-ins.
//
// RUNNER_PICK_TRACES=<file> appends every scenario's trace to the file, to read or to replay with
// `everystate conform`.
//
// Each scenario gets its own MC module (mcModule) with the scenario's order, job and down steps.
// What each provider sells comes from labelForShape, so the model always checks the catalog the
// code has today.
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { labelForShape, shapePlatform, type ShapePlatform } from "@relayrunner/providers";
import { relayInputs, type RunnerKey } from "@relayrunner/runner-order";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { Env } from "../../src/env.ts";
import { createTestEnv } from "../../src/testing.ts";

const github = vi.hoisted(() => ({ orgAppSlugs: vi.fn(), userCanReadRepo: vi.fn() }));
vi.mock("../../src/github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
  orgAppSlugs: github.orgAppSlugs,
}));
vi.mock("../../src/github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/github/repos-api.ts")>()),
  userCanReadRepo: github.userCanReadRepo,
}));

const { Router } = await import("../../src/durable-objects/router.ts");
const { MachineLink } = await import("../../src/durable-objects/machine-link.ts");
const { autoPick } = await import("../../src/routing/auto-jobs.ts");
const { createDb } = await import("../../src/db/index.ts");
const { watchWalks } = await import("../../src/routing/pick-trace.ts");
type WalkedPick = import("../../src/routing/pick-trace.ts").WalkedPick;

const everystate = (await import(
  createRequire(import.meta.url).resolve("everystate")
)) as typeof import("everystate");
const spec = readFileSync(new URL("RunnerPick.tla", import.meta.url), "utf8");

// ---------- The world every scenario shares ----------

// GitHub can't be blocked in the model. Of the others, the test can block Blacksmith, by leaving
// its App off the org.
const HOSTED = ["github", "blacksmith", "boat", "starsling"] as const;
type Hosted = (typeof HOSTED)[number];
type Mid = "m1" | "m2";
type Status = "online" | "offline" | "paused";

interface Shape {
  os: "linux" | "macos";
  arch: "x64" | "arm64";
  cpus: number;
}
// m1: an 8-CPU Linux box. m2: a 10-CPU Apple silicon Mac. Both are shared with anyone, and have
// free slots.
const MACHINES: Record<Mid, { name: string; shape: Shape }> = {
  m1: { name: "linux-box", shape: { os: "linux", arch: "x64", cpus: 8 } },
  m2: { name: "mac-mini", shape: { os: "macos", arch: "arm64", cpus: 10 } },
};

const USER = { id: "u1", github: 501, login: "ada" };
const WORKSPACE = { id: "w1", installationId: 7, login: "acme", repositoryId: 1 };
const RUN_ID = 1000;

// ---------- Scenarios ----------

interface Scenario {
  name: string;
  order: RunnerKey[];
  job: Shape;
  status?: Partial<Record<Mid, Status>>;
  blacksmithBlocked?: boolean;
}

const SCENARIOS: Scenario[] = [
  {
    name: "a machine that fits takes the job",
    order: ["machine", "blacksmith", "github"],
    job: { os: "linux", arch: "x64", cpus: 4 },
  },
  {
    name: "the Mac takes a macOS job",
    order: ["machine", "github"],
    job: { os: "macos", arch: "arm64", cpus: 8 },
  },
  {
    name: "a job too big for every machine goes to the next step",
    order: ["machine", "blacksmith", "github"],
    job: { os: "linux", arch: "x64", cpus: 16 },
  },
  {
    name: "an offline machine is skipped",
    order: ["machine", "github"],
    status: { m1: "offline" },
    job: { os: "linux", arch: "x64", cpus: 2 },
  },
  {
    name: "a paused machine is skipped",
    order: ["machine", "github"],
    status: { m1: "paused" },
    job: { os: "linux", arch: "x64", cpus: 2 },
  },
  {
    name: "a hosted provider picks its smallest size that fits",
    order: ["blacksmith", "machine"],
    job: { os: "linux", arch: "x64", cpus: 3 },
  },
  {
    name: "a blocked provider passes the job on",
    order: ["blacksmith", "boat"],
    blacksmithBlocked: true,
    job: { os: "linux", arch: "x64", cpus: 2 },
  },
  {
    name: "nothing in the order can run the job",
    order: ["machine", "blacksmith"],
    status: { m2: "offline" },
    job: { os: "macos", arch: "arm64", cpus: 4 },
  },
  ...randomScenarios(60, 20261130),
];

// Single picks over random shapes, orders, machine states and a blocked Blacksmith.
function randomScenarios(count: number, seed: number): Scenario[] {
  let s = seed;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const statuses = ["online", "online", "offline", "paused"] as const;
  return Array.from({ length: count }, (_, i) => {
    const keys: RunnerKey[] = ["machine", ...HOSTED];
    const order = keys.filter(() => rand() < 0.75).toSorted(() => rand() - 0.5);
    if (!order.length) order.push("machine");
    return {
      name: `random ${i + 1}`,
      order,
      job: {
        os: pick(["linux", "linux", "macos"] as const),
        arch: pick(["x64", "arm64"] as const),
        cpus: pick([2, 3, 4, 8, 12, 16, 32]),
      },
      status: { m1: pick(statuses), m2: pick(statuses) },
      blacksmithBlocked: rand() < 0.3,
    };
  });
}

// ---------- Durable Object stand-ins ----------

// Storage like a Durable Object's, with blockConcurrencyWhile running one callback at a time.
function memoryState() {
  const data = new Map<string, unknown>();
  let lock = Promise.resolve();
  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") data.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
    },
    delete: async (keys: string | string[]) => {
      let deleted = false;
      for (const key of [keys].flat()) deleted = data.delete(key) || deleted;
      return deleted;
    },
    list: async ({ prefix = "", limit = Infinity }: { prefix?: string; limit?: number } = {}) =>
      new Map(
        [...data]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, limit)
          .map(([key, value]) => [key, structuredClone(value)]),
      ),
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    deleteAll: async () => data.clear(),
  };
  const blockConcurrencyWhile = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn);
    lock = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  return { ctx: { storage, blockConcurrencyWhile, getWebSockets: () => [] } };
}

// ---------- Running a scenario ----------

const statusOf = (sc: Scenario, m: Mid): Status => sc.status?.[m] ?? "online";

// Runs the scenario's pick and returns the walk decideRoute reported and the machine that granted
// the job a hold, if any.
async function run(sc: Scenario) {
  const env = await createTestEnv();
  const now = Date.now();
  const order = JSON.stringify({ steps: sc.order.map((key) => ({ key })) });
  const sql = [
    `insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (${WORKSPACE.installationId}, 10, '${WORKSPACE.login}', 'Organization', ?1, ?1)`,
    `insert into workspace (id, installation_id, name, slug, runner_order, created_at) values ('${WORKSPACE.id}', ${WORKSPACE.installationId}, 'w1', 'w1', '${order}', ?1)`,
    `insert into user (id, name, email, email_verified, created_at, updated_at) values ('${USER.id}', '${USER.login}', '${USER.login}@example.com', 1, ?1, ?1)`,
    `insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a-${USER.id}', '${USER.github}', 'github', '${USER.id}', ?1, ?1)`,
    `insert into workspace_member (id, workspace_id, user_id, role, created_at) values ('w1-${USER.id}', '${WORKSPACE.id}', '${USER.id}', 'member', ?1)`,
  ];
  for (const [m, { name, shape }] of Object.entries(MACHINES) as [Mid, (typeof MACHINES)[Mid]][])
    sql.push(
      `insert into machine (id, workspace_id, user_id, name, os, arch, cpu_cores, token_hash, source, sharing, paused_at, created_at, updated_at) values ('${m}', '${WORKSPACE.id}', '${USER.id}', '${name}', '${shape.os}', '${shape.arch}', ${shape.cpus}, 'hash-${m}', 'connect', 'anyone', ${statusOf(sc, m) === "paused" ? "?1" : "null"}, ?1, ?1)`,
      `insert into machine_workspace (machine_id, workspace_id, created_at) values ('${m}', '${WORKSPACE.id}', ?1)`,
    );
  for (const statement of sql) await env.DB.prepare(statement).bind(now).run();

  // Each machine: the real MachineLink, with its live status (normally its socket) set here.
  const fullEnv = { ...env } as Env;
  const links = {} as Record<Mid, InstanceType<typeof MachineLink>>;
  for (const m of Object.keys(MACHINES) as Mid[]) {
    const link = new MachineLink(memoryState().ctx as never, fullEnv);
    link.status = async () =>
      ({
        online: statusOf(sc, m) !== "offline",
        state: "idle",
        connectedAt: now,
        slots: 2,
        running: 0,
      }) as never;
    links[m] = link;
  }
  let held: Mid | undefined;
  Object.assign(fullEnv, {
    MACHINE_LINK: {
      getByName: (m: Mid) => ({
        status: () => links[m].status(),
        reserve: async (want: { routeId: string; workspaceId: string }) => {
          const granted = await links[m].reserve(want);
          if (granted) held = m;
          return granted;
        },
        dropHold: (routeId: string) => links[m].dropHold(routeId),
        run: async () => "sent",
        setWaiting: async () => {},
        spilled: async () => {},
      }),
    },
  });
  const router = new Router(memoryState().ctx as never, fullEnv);

  github.orgAppSlugs.mockReset().mockResolvedValue(sc.blacksmithBlocked ? [] : ["blacksmith-sh"]);
  github.userCanReadRepo.mockReset().mockResolvedValue(true);

  let walk: WalkedPick | undefined;
  const stop = watchWalks((pick) => {
    if ((pick.request as { runId?: number }).runId === RUN_ID) walk = pick;
  });
  try {
    const actor = { id: USER.github, login: USER.login };
    // As the pick runner builds the Router's input (durable-objects/pick-runner.ts).
    const context = {
      repo: `${WORKSPACE.login}/app`,
      runId: RUN_ID,
      runAttempt: 1,
      workflow: "CI",
      workflowPath: ".github/workflows/ci.yml",
      startedBy: actor,
      triggeredBy: actor,
      shape: sc.job,
      ...relayInputs({}),
    };
    const auto = await autoPick(createDb(env.DB), {
      workspaceId: WORKSPACE.id,
      repositoryId: WORKSPACE.repositoryId,
      context,
      relayJob: "relay",
      private: true,
    });
    await router.route({
      workspaceId: WORKSPACE.id,
      installationId: WORKSPACE.installationId,
      repositoryId: WORKSPACE.repositoryId,
      repo: context.repo,
      runId: RUN_ID,
      ...relayInputs({ ...context, ...auto.inputs }),
      private: true,
      startedBy: actor,
      triggeredBy: actor,
      runAttempt: 1,
      retry: null,
      size: auto.size,
      first: auto.first,
      platform: auto.platform,
      cpus: sc.job.cpus,
    });
  } finally {
    stop();
  }
  if (!walk) throw new Error("decideRoute reported no walk");
  return { walk, held };
}

// ---------- The trace, in the model's terms ----------

// The model's platforms are an os and an arch. Windows is outside it.
const PLATFORMS: [ShapePlatform, Pick<Shape, "os" | "arch">][] = [
  ["linux", { os: "linux", arch: "x64" }],
  ["arm", { os: "linux", arch: "arm64" }],
  ["macos", { os: "macos", arch: "arm64" }],
  ["macos-intel", { os: "macos", arch: "x64" }],
];

// What a provider sells on a platform, read from labelForShape: each label and its size.
function sizesSold(provider: string, platform: ShapePlatform) {
  const byLabel = new Map<string, number>();
  for (let vcpus = 1; vcpus <= 64; vcpus++) {
    const label = labelForShape(provider, platform, vcpus, { runId: 1, publicRepo: false });
    if (label) byLabel.set(label, vcpus);
  }
  return byLabel;
}
const catalog = (provider: string): Shape[] =>
  PLATFORMS.flatMap(([platform, osArch]) =>
    [...new Set(sizesSold(provider, platform).values())].map((cpus) => ({ ...osArch, cpus })),
  );

const runner = (step: string, m: string, shape: Shape) => ({ kind: "runner", step, m, shape });

function traceOf(sc: Scenario, { walk, held }: Awaited<ReturnType<typeof run>>) {
  const down = [
    ...(Object.keys(MACHINES) as Mid[]).filter((m) => statusOf(sc, m) !== "online"),
    ...(sc.blacksmithBlocked ? ["blacksmith"] : []),
  ];
  const lines: object[] = [
    { state: { order: sc.order, job: sc.job, down, idx: 1, answer: { kind: "picking" } } },
  ];
  // Every step the walk skipped, in the order it walked them.
  walk.walked.forEach((_, i) => lines.push({ action: "Skip", state: { idx: i + 2 } }));
  const { runner: label, step } = walk.decision;
  if (label === null) lines.push({ action: "GiveUp", state: { answer: { kind: "none" } } });
  else if (step === "machine") {
    if (!held) throw new Error("the machine step answered without a hold");
    lines.push({
      action: "TakeMachine",
      state: { answer: runner("machine", held, MACHINES[held].shape) },
    });
  } else {
    const cpus = sizesSold(step!, shapePlatform(sc.job.os, sc.job.arch)).get(label);
    if (cpus === undefined)
      throw new Error(`${step} answered with ${label}, which it doesn't sell`);
    lines.push({
      action: "TakeHosted",
      state: { answer: runner(step!, "none", { os: sc.job.os, arch: sc.job.arch, cpus }) },
    });
  }
  return lines;
}

// ---------- The scenario's MC module ----------

const tla = (v: unknown): string => {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return `<<${v.map(tla).join(", ")}>>`;
  return `[${Object.entries(v as object)
    .map(([k, x]) => `${k} |-> ${tla(x)}`)
    .join(", ")}]`;
};
const set = (xs: unknown[]) => `{${xs.map(tla).join(", ")}}`;
const fn = (domain: readonly string[], value: (k: string) => string) =>
  `[x \\in ${set([...domain])} |-> CASE ${domain.map((k) => `x = ${tla(k)} -> ${value(k)}`).join("\n    [] ")}]`;

function mcModule(sc: Scenario) {
  const module = `---- MODULE MCConform ----
EXTENDS RunnerPick
MCHosted == ${set([...HOSTED])}
MCCatalog == ${fn(HOSTED, (p) => set(catalog(p)))}
MCBlockable == ${set(HOSTED.filter((p): p is Exclude<Hosted, "github"> => p !== "github"))}
MCMachines == ${set(Object.keys(MACHINES))}
MCShape == ${fn(Object.keys(MACHINES), (m) => tla(MACHINES[m as Mid].shape))}
MCOrders == {${tla(sc.order)}}
MCJobs == {${tla(sc.job)}}
====
`;
  const config = `INIT Init
NEXT Next
CONSTANTS
${["Hosted", "Catalog", "Blockable", "Machines", "Shape", "Orders", "Jobs"].map((c) => `  ${c} <- MC${c}`).join("\n")}
  Mutation = "none"
INVARIANTS
  TypeOK RightPlatform EnoughCpus RealAndUp SmallestThatFits FirstFit NoRunnerOnlyWhenNothing
`;
  return { module, config };
}

function conform(sc: Scenario, trace: object[]) {
  const { module, config } = mcModule(sc);
  return everystate.conform({
    root: "MCConform",
    modules: { RunnerPick: spec, MCConform: module },
    config,
    trace: trace as never,
  });
}

// A failure says which observation the model refused, what it allowed instead, and the trace.
function explain(result: ReturnType<typeof conform>, trace: object[]) {
  return JSON.stringify(
    {
      status: result.status,
      name: result.name,
      message: result.message,
      failed: result.failed?.observation,
      before: result.before,
      nearest: result.nearest,
      hints: result.hints,
      trace,
    },
    null,
    1,
  );
}

// ---------- Tests ----------

beforeAll(async () => {
  await everystate.init();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const quiet = () => {
  for (const level of ["info", "log", "warn"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
};

describe("the Router's picks are runs RunnerPick.tla allows", () => {
  test.each(SCENARIOS.map((sc) => [sc.name, sc] as const))("%s", async (_, sc) => {
    quiet();
    const trace = traceOf(sc, await run(sc));
    const verdict = conform(sc, trace);
    if (process.env.RUNNER_PICK_TRACES)
      appendFileSync(
        process.env.RUNNER_PICK_TRACES,
        `### ${sc.name}: ${verdict.status} ${verdict.matched}/${verdict.observations}\n${trace.map((l) => JSON.stringify(l)).join("\n")}\n`,
      );
    expect(verdict.status, explain(verdict, trace)).toBe("conforms");
  });
});

describe("conformance catches a run the model doesn't allow", () => {
  test("a trace that sends the job past a machine that fit is refused", async () => {
    quiet();
    const sc = SCENARIOS[0]!;
    const trace = traceOf(sc, await run(sc));
    // The real run took m1. Claim it went to Blacksmith instead, after skipping the machine step.
    const tampered = [
      trace[0]!,
      { action: "Skip", state: { idx: 2 } },
      {
        action: "TakeHosted",
        state: { answer: runner("blacksmith", "none", { os: "linux", arch: "x64", cpus: 4 }) },
      },
    ];
    expect(conform(sc, tampered).status).toBe("mismatch");
  });
});

import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { RunnerOrder } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { AttemptJob } from "../github/actions-api.ts";
import { recordNativeCheckJob } from "./native-check-jobs.ts";
import { canMove, maybeRefusedBy, rerunFor, retryRefusedRun } from "./refused-retries.ts";
import * as testing from "../testing.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

afterEach(() => vi.unstubAllGlobals());

const REFUSED =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
const START = "2026-12-30T18:00:00Z";

let jobIds = 0;
const job = (name: string, over: Partial<AttemptJob> = {}): AttemptJob => ({
  id: ++jobIds,
  name,
  run_attempt: 1,
  conclusion: "failure",
  labels: ["ubuntu-latest"],
  started_at: START,
  completed_at: START,
  runner_name: null,
  steps: [],
  ...over,
});
const passed = (name: string, over: Partial<AttemptJob> = {}) =>
  job(name, { conclusion: "success", runner_name: "GitHub Actions 7", ...over });
const relayJob = (name: string) =>
  passed(`${name} / RelayRunner`, { labels: ["relayrunner"], runner_name: "pick" });

const BLACKSMITH = "blacksmith-2vcpu-ubuntu-2404";
const PAUSED = "##[error]Blacksmith didn't run this job because Blacksmith services are paused.";
const step = (name: string, conclusion: string) => ({
  name,
  number: 1,
  conclusion,
  started_at: START,
});
// A job a Blacksmith runner took and failed in setup.
const unstarted = (name: string, over: Partial<AttemptJob> = {}) =>
  job(name, {
    labels: [BLACKSMITH],
    runner_name: "blacksmith-1",
    steps: [step("Set up job", "failure")],
    ...over,
  });

describe("maybeRefusedBy", () => {
  test("GitHub: a failed job that never got a runner", () => {
    expect(maybeRefusedBy(job("test"))).toBe("github");
    expect(maybeRefusedBy(job("test", { runner_name: "GitHub Actions 7" }))).toBeNull();
    expect(maybeRefusedBy(job("test", { conclusion: "cancelled" }))).toBeNull();
    expect(maybeRefusedBy(job("test", { labels: ["rr-0123456789ab"] }))).toBeNull();
  });

  test("Blacksmith: a failed job that never ran a step of its own", () => {
    expect(maybeRefusedBy(unstarted("test"))).toBe("blacksmith");
    const steps = [step("Set up job", "success"), step("Run tests", "failure")];
    expect(maybeRefusedBy(unstarted("test", { steps }))).toBeNull();
    expect(maybeRefusedBy(unstarted("test", { labels: ["depot-ubuntu-24.04"] }))).toBeNull();
  });
});

describe("canMove", () => {
  const order = (...keys: string[]) =>
    ({ steps: keys.map((key) => ({ key })) }) as unknown as RunnerOrder;
  const pick = (skipped: [string, string][] = []) => ({
    skipped: skipped.map(([key, reason]) => ({ key, reason })),
    machine: ["self-hosted"],
    github: ["ubuntu-latest"],
    hosted: { blacksmith: ["blacksmith-2vcpu-ubuntu-2404"] },
  });

  const movesOffGitHub = (steps: RunnerOrder, from: ReturnType<typeof pick>) =>
    canMove(steps, from, new Set(["github"]));

  test("a job Blacksmith refused goes to GitHub, unless GitHub refuses jobs too", () => {
    const steps = order("blacksmith", "github");
    expect(canMove(steps, pick(), new Set(["blacksmith"]))).toBe(true);
    expect(canMove(steps, pick(), new Set(["blacksmith", "github"]))).toBe(false);
    const passed = order("github", "blacksmith");
    const after = pick([["github", "github_refused"]]);
    expect(canMove(passed, after, new Set(["blacksmith"]))).toBe(false);
  });

  test("a step after GitHub that the relay set up", () => {
    expect(movesOffGitHub(order("github", "blacksmith"), pick())).toBe(true);
    expect(movesOffGitHub(order("github", "depot"), pick())).toBe(false);
  });

  test("a full machine, which the job can wait for", () => {
    const steps = order("machine", "github");
    expect(movesOffGitHub(steps, pick([["machine", "machine_full"]]))).toBe(true);
    expect(movesOffGitHub(steps, pick([["machine", "no_machine"]]))).toBe(false);
  });

  test("not a step that's over its limit or turned off, nor GitHub alone", () => {
    const steps = order("blacksmith", "github");
    expect(movesOffGitHub(steps, pick([["blacksmith", "minutes_limit"]]))).toBe(false);
    const off = { steps: [{ key: "github" }, { key: "blacksmith", skipped: true }] };
    expect(movesOffGitHub(off as unknown as RunnerOrder, pick())).toBe(false);
    expect(movesOffGitHub(order("github"), pick())).toBe(false);
  });
});

describe("rerunFor", () => {
  const plan = (jobs: AttemptJob[], from: typeof relays) =>
    rerunFor(jobs, jobs.filter(maybeRefusedBy), from, true);
  const relays = [
    { name: "relay-lint", label: "ubuntu-latest" },
    { name: "relay-test", label: "ubuntu-latest" },
  ];

  test("the whole run when nothing in it ran", () => {
    const jobs = [job("Lint"), job("Test"), job("deploy", { conclusion: "skipped" })];
    expect(plan(jobs, relays)).toEqual({ whole: true });
  });

  test("only the refused job's relay when another job ran", () => {
    const jobs = [passed("lint"), job("test (node 24)")];
    expect(plan(jobs, relays)).toEqual({ relay: relays[1] });
  });

  test("a job in a called workflow goes by its caller too", () => {
    const called = [{ name: "ci / relay-test", label: "ubuntu-latest" }];
    expect(plan([passed("lint"), job("ci / test")], called)).toEqual({
      relay: called[0],
    });
  });

  test("by label when the names don't match and GitHub refused every job there", () => {
    const jobs = [passed("Build", { labels: ["rr-0123456789ab"] }), job("Run tests")];
    expect(plan(jobs, relays)).toEqual({ relay: relays[0] });
  });

  test("nothing when it could run a finished job again", () => {
    expect(plan([passed("Check style"), job("Run tests")], relays)).toBeNull();
  });
});

describe("retryRefusedRun", () => {
  let env: Env;
  let count = 0;
  beforeAll(async () => {
    env = await testing.createTestEnv();
  });

  const BLACKSMITH_AFTER = { steps: [{ key: "github" }, { key: "blacksmith" }] };

  // A workspace whose order is `order`, and a run whose `relays` each sent a job to GitHub.
  async function setup(
    relays: string[],
    order: object = BLACKSMITH_AFTER,
    over: Partial<typeof schema.routeDecision.$inferInsert> = {},
  ) {
    count += 1;
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(
      env,
      cookie,
      `Refused ${count}`,
      `refused-${count}`,
    );
    const installationId = 8100 + count;
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: `refused-org-${count}`,
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, installationId);
    await db
      .update(schema.workspace)
      .set({ runnerOrder: JSON.stringify(order) })
      .where(eq(schema.workspace.id, workspace.id));
    const ws = {
      workspaceId: workspace.id,
      installationId,
      repositoryId: installationId * 10,
      runId: 700_000 + count,
    };
    for (const relay of relays) await decide(ws, relay, over);
    return ws;
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  async function decide(
    ws: Setup,
    relay: string,
    over: Partial<typeof schema.routeDecision.$inferInsert> = {},
  ) {
    const db = createDb(env.DB);
    const [row] = await db
      .insert(schema.routeDecision)
      .values({
        workspaceId: ws.workspaceId,
        repositoryId: ws.repositoryId,
        runId: ws.runId,
        runAttempt: 1,
        pickJobId: `pick-${relay}-${over.runAttempt ?? 1}`,
        step: "github",
        runner: "ubuntu-latest",
        skipped: [],
        notInOrder: [],
        machine: [],
        github: ["ubuntu-latest"],
        hosted: { blacksmith: ["blacksmith-2vcpu-ubuntu-2404"] },
        ...over,
      })
      .returning({ id: schema.routeDecision.id });
    await db.insert(schema.routeDecisionRelay).values({ decisionId: row!.id, job: relay });
  }

  const completed = (ws: Setup, runAttempt = 1) =>
    ({
      event: "workflow_run",
      action: "completed",
      installationId: ws.installationId,
      repository: { id: ws.repositoryId, fullName: "acme/app" },
      run: {
        id: ws.runId,
        runAttempt,
        workflowName: "CI",
        conclusion: "failure",
        triggeredBy: { id: 2, login: "zach" },
      },
    }) as unknown as Extract<WebhookMessage, { event: "workflow_run" }>;

  // GitHub, with the attempt's `jobs`. `annotations` go on every job.
  function stub(jobs: AttemptJob[], annotations: string[] = [REFUSED], logs?: string) {
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (init?.method === "POST") {
          posts.push(pathname.replace("/repos/acme/app/actions/", ""));
          return new Response(null, { status: 201 });
        }
        if (pathname.endsWith("/jobs")) return Response.json({ jobs });
        if (pathname.endsWith("/annotations"))
          return Response.json(annotations.map((message) => ({ message })));
        if (logs && pathname.endsWith("/logs")) return new Response(logs);
        return new Response("", { status: 404 });
      }),
    );
    const githubRefused = vi.fn(async () => {});
    const providerSpendLimited = vi.fn(async () => {});
    const router = { githubRefused, providerSpendLimited };
    const spied = { ...env, ROUTER: { getByName: () => router } } as unknown as Env;
    return { env: spied, posts, githubRefused, providerSpendLimited };
  }

  const retries = (ws: Setup) =>
    createDb(env.DB).select().from(schema.jobRetry).where(eq(schema.jobRetry.runId, ws.runId));

  test("re-runs the relay with GitHub last and tells the Router, retries off", async () => {
    const ws = await setup(["relay-test"]);
    const relay = relayJob("relay-test");
    const github = stub([relay, job("test")]);
    expect(await retryRefusedRun(github.env, completed(ws))).toBe(true);
    expect(github.posts).toEqual([`jobs/${relay.id}/rerun`]);
    expect(github.githubRefused).toHaveBeenCalledWith(ws.installationId, Date.parse(START));
    expect(await retries(ws)).toMatchObject([
      { kind: "github_refused", runner: "other", failedStep: "github", status: "requested" },
    ]);
    // A redelivered webhook asks nothing more.
    await retryRefusedRun(github.env, completed(ws));
    expect(github.posts).toHaveLength(1);
  });

  test("re-runs the whole run when GitHub refused every job of several relays", async () => {
    const ws = await setup(["relay-lint", "relay-test"]);
    const github = stub([relayJob("relay-lint"), relayJob("relay-test"), job("L"), job("T")]);
    await retryRefusedRun(github.env, completed(ws));
    expect(github.posts).toEqual([`runs/${ws.runId}/rerun`]);
  });

  test.each([
    ["in the attempt it ran in", true],
    ["listed again under a new id", false],
  ])("re-runs only the relay beside a native check %s", async (_, sameId) => {
    const ws = await setup(["relay-test"]);
    const runnerName = `relayrunner-pick-${ws.runId}`;
    const check = passed("pr-title", { labels: ["relayrunner"], runner_name: runnerName });
    const id = sameId ? check.id : ++jobIds;
    const db = createDb(env.DB);
    await db.insert(schema.workflowJob).values({
      id,
      installationId: ws.installationId,
      repositoryId: ws.repositoryId,
      repositoryFullName: "acme/app",
      runId: ws.runId,
      runAttempt: 1,
      kind: "pick",
      name: "pr-title",
      labels: ["relayrunner"],
      headSha: "abc",
      status: "completed",
      conclusion: "success",
      runnerName,
      githubCreatedAt: new Date(START),
    });
    await recordNativeCheckJob(db, id);
    const relay = relayJob("relay-test");
    const github = stub([check, relay, job("test")]);
    await retryRefusedRun(github.env, completed(ws));
    expect(github.posts).toEqual([`jobs/${relay.id}/rerun`]);
    expect(await retries(ws)).toMatchObject([{ relayJobId: relay.id }]);
  });

  test("moves one relay per attempt when another job ran", async () => {
    const ws = await setup(["relay-build", "relay-lint", "relay-test"]);
    const first = [
      relayJob("relay-build"),
      relayJob("relay-lint"),
      relayJob("relay-test"),
      passed("build"),
      job("lint"),
      job("test"),
    ];
    let github = stub(first);
    await retryRefusedRun(github.env, completed(ws));
    expect(github.posts).toEqual([`jobs/${first[1]!.id}/rerun`]);

    // Attempt 2: `lint` passed on Blacksmith. GitHub lists the rest again under new ids, and the
    // refused job no longer has its annotation.
    await decide(ws, "relay-lint", {
      runAttempt: 2,
      step: "blacksmith",
      runner: "blacksmith-2vcpu-ubuntu-2404",
    });
    const second = [
      relayJob("relay-build"),
      relayJob("relay-lint"),
      relayJob("relay-test"),
      passed("build"),
      passed("lint", { labels: ["blacksmith-2vcpu-ubuntu-2404"] }),
      job("test"),
    ];
    github = stub(second, []);
    await retryRefusedRun(github.env, completed(ws, 2));
    expect(github.posts).toEqual([`jobs/${second[2]!.id}/rerun`]);
    expect(github.githubRefused).not.toHaveBeenCalled();
  });

  describe("when Blacksmith refuses the account's jobs", () => {
    const order = { steps: [{ key: "blacksmith" }, { key: "github" }] };
    const onBlacksmith = { step: "blacksmith", runner: BLACKSMITH };

    test("re-runs the relay and tells the Router, from the job's log", async () => {
      const ws = await setup(["relay-test"], order, onBlacksmith);
      const relay = relayJob("relay-test");
      const github = stub([relay, unstarted("test")], [], PAUSED);
      expect(await retryRefusedRun(github.env, completed(ws))).toBe(true);
      expect(github.posts).toEqual([`jobs/${relay.id}/rerun`]);
      expect(github.providerSpendLimited).toHaveBeenCalledWith("blacksmith", Date.parse(START));
      expect(github.githubRefused).not.toHaveBeenCalled();
      expect(await retries(ws)).toMatchObject([
        { kind: "provider_spend_limit", failedStep: "blacksmith", status: "requested" },
      ]);
    });

    test("re-runs the whole run when it refused every job of several relays", async () => {
      const ws = await setup(["relay-lint", "relay-test"], order, onBlacksmith);
      const relays = [relayJob("relay-lint"), relayJob("relay-test")];
      const github = stub([...relays, unstarted("L"), unstarted("T")], [PAUSED]);
      await retryRefusedRun(github.env, completed(ws));
      expect(github.posts).toEqual([`runs/${ws.runId}/rerun`]);
    });

    test("leaves the job when GitHub refuses the run's jobs too", async () => {
      const ws = await setup(["relay-test"], order, onBlacksmith);
      await decide(ws, "relay-lint");
      const relays = [relayJob("relay-lint"), relayJob("relay-test")];
      const github = stub([...relays, job("lint"), unstarted("test")], [REFUSED, PAUSED]);
      expect(await retryRefusedRun(github.env, completed(ws))).toBe(true);
      expect(github.posts).toEqual([]);
      expect(github.githubRefused).toHaveBeenCalledTimes(1);
      expect(github.providerSpendLimited).toHaveBeenCalledTimes(1);
    });

    test("leaves any other setup failure to the retry rules", async () => {
      const ws = await setup(["relay-test"], order, onBlacksmith);
      const logs = "##[error]Unable to resolve action acme/missing@v1";
      const github = stub([relayJob("relay-test"), unstarted("test")], [], logs);
      expect(await retryRefusedRun(github.env, completed(ws))).toBe(false);
      expect(github.posts).toEqual([]);
      expect(github.providerSpendLimited).not.toHaveBeenCalled();
    });
  });

  test("stops once a re-run found no runner", async () => {
    const ws = await setup(["relay-lint", "relay-test"]);
    const jobs = () => [
      relayJob("relay-lint"),
      relayJob("relay-test"),
      passed("build", { labels: ["macos-latest"] }),
      job("lint"),
      job("test"),
    ];
    await retryRefusedRun(stub(jobs()).env, completed(ws));
    await decide(ws, "relay-lint", { runAttempt: 2, step: null, runner: null });
    const github = stub(jobs(), []);
    expect(await retryRefusedRun(github.env, completed(ws, 2))).toBe(true);
    expect(github.posts).toEqual([]);
  });

  test("leaves the job, and tells the Router, when no other runner could take it", async () => {
    const ws = await setup(["relay-test"], { steps: [{ key: "github" }] });
    const github = stub([relayJob("relay-test"), job("test")]);
    expect(await retryRefusedRun(github.env, completed(ws))).toBe(true);
    expect(github.posts).toEqual([]);
    expect(github.githubRefused).toHaveBeenCalledTimes(1);
    expect(await retries(ws)).toEqual([]);
  });

  test("leaves other failures to the retry rules", async () => {
    const ws = await setup(["relay-test"]);
    const other = stub([relayJob("relay-test"), job("test")], ["The runner was lost."]);
    expect(await retryRefusedRun(other.env, completed(ws))).toBe(false);
    const ran = stub([
      relayJob("relay-test"),
      passed("test", { conclusion: "failure", runner_name: "GitHub Actions 7" }),
    ]);
    expect(await retryRefusedRun(ran.env, completed(ws))).toBe(false);
    expect([...other.posts, ...ran.posts]).toEqual([]);
  });
});

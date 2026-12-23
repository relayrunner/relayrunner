import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { noteUnstartedMatrices, routedMatrices, unstartedMatrices } from "./unstarted-matrix.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

afterEach(() => vi.unstubAllGlobals());

const JOB = "11111111-2222-3333-4444-555555555555";
const pick = (name: string, runner: string | null = "blacksmith-2vcpu") => ({
  pickJobId: `${JOB}:${name}`,
  runner,
});
const job = (name: string, conclusion: string | null = "success", labels = ["ubuntu-latest"]) => ({
  name,
  conclusion,
  labels,
});

test("routedMatrices groups an attempt's picks by the entry whose legs they are", () => {
  expect(
    routedMatrices([
      { pickJobId: JOB, runner: "ubuntu-latest" },
      { pickJobId: null, runner: "ubuntu-latest" },
      pick("build"),
      pick("shards (1)", "a"),
      pick("shards (2)", "b"),
      pick("e2e (1)", null),
    ]),
  ).toEqual([{ name: "shards", runners: ["a", "b"] }]);
  // Two relays with an entry of the same name routed two matrices.
  const other = { pickJobId: `other:shards (1)`, runner: "c" };
  expect(routedMatrices([pick("shards (1)", "a"), other])).toHaveLength(2);
});

describe("unstartedMatrices", () => {
  const shards = { name: "shards", runners: ["a", "b"] };
  const e2e = { name: "e2e", runners: ["c"] };
  const names = (jobs: ReturnType<typeof job>[]) =>
    unstartedMatrices([shards, e2e], jobs).map(({ name }) => name);

  test("finds the matrices the run has no job for", () => {
    expect(names([job("relay / RelayRunner"), job("e2e (chrome)")])).toEqual(["shards"]);
    expect(names([job("relay / RelayRunner")])).toEqual(["shards", "e2e"]);
  });

  test("knows a leg in a called workflow, and a matrix GitHub skipped", () => {
    expect(names([job("ci / shards (a / b)"), job("e2e", "skipped")])).toEqual([]);
  });

  test("a job that failed, was cancelled or hasn't ended explains the run", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", null])
      expect(names([job("lint", conclusion)])).toEqual([]);
  });

  test("jobs with names of their own on a matrix's runners may be its legs", () => {
    const named = (name: string) => job(name, "success", ["a"]);
    expect(names([named("Shard one"), named("Shard two")])).toEqual(["e2e"]);
    // One other job on the same label isn't a matrix of two.
    expect(names([named("lint")])).toEqual(["shards", "e2e"]);
  });
});

describe("noteUnstartedMatrices", () => {
  let env: Env;
  let count = 0;

  beforeAll(async () => {
    env = await testing.createTestEnv();
  });

  const WORKFLOW = ".github/workflows/ci.yml";
  const RUN = 7100;

  /** A workspace whose relay routed `shards` with `count: 2`, seen on the Router page at `seenAt`. */
  async function setup(seenAt = Date.now() - 60_000) {
    count += 1;
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(
      env,
      cookie,
      `Matrix ${count}`,
      `matrix-${count}`,
    );
    const db = createDb(env.DB);
    const repositoryId = 71_000 + count;
    const fullName = `matrix-org-${count}/app`;
    await db.insert(schema.routeDecision).values(
      ["shards (1)", "shards (2)"].map((name) => ({
        workspaceId: workspace.id,
        repositoryId,
        runId: RUN,
        runAttempt: 1,
        pickJobId: `${JOB}:${name}`,
        step: "github",
        runner: "ubuntu-latest",
        skipped: [],
        notInOrder: [],
        machine: [],
        github: [],
      })),
    );
    await db.insert(schema.autoJob).values({
      workspaceId: workspace.id,
      repositoryId,
      repository: fullName,
      workflowPath: WORKFLOW,
      workflow: "CI",
      relayJob: "relay-shards",
      lastSeenAt: new Date(seenAt),
    });
    return { workspaceId: workspace.id, repositoryId, fullName, cookie };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  const finished = (ws: Setup, run: object = {}) =>
    ({
      event: "workflow_run",
      action: "completed",
      installationId: 1,
      repository: { id: ws.repositoryId, fullName: ws.fullName },
      run: {
        id: RUN,
        runAttempt: 1,
        conclusion: "failure",
        workflowName: "CI",
        workflowPath: WORKFLOW,
        ...run,
      },
    }) as unknown as Extract<WebhookMessage, { event: "workflow_run" }>;

  function github(jobs: object[]) {
    const fetched = vi.fn(async () => Response.json({ total_count: jobs.length, jobs }));
    vi.stubGlobal("fetch", fetched);
    return fetched;
  }

  const logged = (ws: Setup) =>
    createDb(env.DB)
      .select({ data: schema.activityEvent.data })
      .from(schema.activityEvent)
      .where(
        and(
          eq(schema.activityEvent.workspaceId, ws.workspaceId),
          eq(schema.activityEvent.type, "job.matrix_unstarted"),
        ),
      );

  const routerJob = async (ws: Setup) => {
    const response = await testing.call(env, `/workspaces/${ws.workspaceId}/auto-jobs`, ws.cookie);
    const body = (await response.json()) as { jobs: { unstarted?: object }[] };
    return body.jobs[0];
  };

  test("logs a matrix GitHub never started once, in Activity and on the Router page", async () => {
    const ws = await setup();
    github([job("relay / RelayRunner")]);
    await noteUnstartedMatrices(env, finished(ws));
    await noteUnstartedMatrices(env, finished(ws));
    expect(await logged(ws)).toEqual([
      {
        data: {
          repository: ws.fullName,
          repositoryId: ws.repositoryId,
          runId: RUN,
          runAttempt: 1,
          workflow: "CI",
          workflowPath: WORKFLOW,
          jobs: [{ name: "shards", count: 2 }],
          routedAt: expect.any(Number),
        },
      },
    ]);
    expect((await routerJob(ws))?.unstarted).toEqual({ count: 2, runId: RUN, runAttempt: 1 });
    const activity = await testing.call(env, `/activity?result=failed`, ws.cookie);
    expect(((await activity.json()) as { items: { type: string }[] }).items).toMatchObject([
      { type: "job.matrix_unstarted" },
    ]);
  });

  test("the Router page drops it once the job is routed again", async () => {
    const ws = await setup();
    github([]);
    await noteUnstartedMatrices(env, finished(ws));
    await createDb(env.DB)
      .update(schema.autoJob)
      .set({ lastSeenAt: new Date(Date.now() + 60_000) })
      .where(eq(schema.autoJob.repositoryId, ws.repositoryId));
    expect((await routerJob(ws))?.unstarted).toBeUndefined();
  });

  test("a pick made before the failed run ended clears it too", async () => {
    const ws = await setup();
    await createDb(env.DB)
      .update(schema.routeDecision)
      .set({ createdAt: new Date(Date.now() - 600_000) })
      .where(eq(schema.routeDecision.repositoryId, ws.repositoryId));
    github([]);
    await noteUnstartedMatrices(env, finished(ws));
    expect(await logged(ws)).toHaveLength(1);
    expect((await routerJob(ws))?.unstarted).toBeUndefined();
  });

  test("a re-run of the failed jobs uses the picks of the attempt before", async () => {
    const ws = await setup();
    github([]);
    await noteUnstartedMatrices(env, finished(ws, { runAttempt: 2 }));
    expect(await logged(ws)).toMatchObject([{ data: { runAttempt: 2 } }]);
  });

  test("GitHub failing doesn't fail the webhook", async () => {
    const ws = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 403 })),
    );
    await noteUnstartedMatrices(env, finished(ws));
    expect(await logged(ws)).toEqual([]);
  });

  test("a run with a failed job, or that passed, logs nothing", async () => {
    const ws = await setup();
    github([job("lint", "failure")]);
    await noteUnstartedMatrices(env, finished(ws));
    const asked = github([]);
    await noteUnstartedMatrices(env, finished(ws, { conclusion: "success" }));
    expect(asked).not.toHaveBeenCalled();
    expect(await logged(ws)).toEqual([]);
  });
});

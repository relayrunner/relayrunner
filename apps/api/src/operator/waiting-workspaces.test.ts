import { beforeAll, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { histogramOf } from "../ingest/job-histogram.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import * as testing from "../testing.ts";
import { loadExclusions, pingKey, renderOperatorPing } from "./operator-pings.ts";
import { pingWaitingWorkspaces, waitingWorkspaces } from "./waiting-workspaces.ts";

let env: Env;
let db: Db;

const MINUTE = 60_000;
const at = new Date(Date.UTC(2030, 0, 2, 12, 30));
const lastHour = new Date(Date.UTC(2030, 0, 2, 11));
const waits = (count: number, minutes: number) => Array<number>(count).fill(minutes * MINUTE);

beforeAll(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
});

async function workspace(slug: string) {
  const { cookie } = await testing.signIn(env);
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

// Rolled-up jobs of one hour: those that ran, by how long each waited, and those that never did.
async function jobs(
  installationId: number,
  step: string,
  waited: number[],
  { hour = lastHour } = {},
) {
  const row = {
    installationId,
    hour,
    runner: `${step || "observed"}:runner`,
    provider: "github",
    usageType: 0,
    public: 0,
    step,
    labels: "[]",
    runnerGroupName: "",
  };
  await db.insert(schema.jobRollupHour).values({
    ...row,
    ran: 1,
    jobs: waited.length,
    waitedJobs: waited.length,
    waitHist: histogramOf(waited),
  });
}

// Routed jobs that ended without a runner in the last hour, by how long each waited: one run each.
let runs = 7_000_000;
async function unstarted(ws: { id: string; installationId: number }, waited: number[]) {
  const completedAt = new Date(lastHour.getTime() + 30 * MINUTE);
  for (const wait of waited) {
    const run = { repositoryId: ws.installationId, runId: (runs += 1), runAttempt: 1 };
    await db.insert(schema.routeDecision).values({
      ...run,
      workspaceId: ws.id,
      step: "machine",
      runner: "rr-1",
      skipped: [],
      notInOrder: [],
      machine: [],
      github: [],
    });
    await db.insert(schema.jobTiming).values({
      ...run,
      id: run.runId,
      installationId: ws.installationId,
      repositoryFullName: "acme/app",
      name: "test",
      workflowName: "CI",
      labels: ["rr-1"],
      conclusion: "cancelled",
      queuedAt: new Date(completedAt.getTime() - wait),
      completedAt,
    });
  }
  // The rollup's row for them, as runJobRollup writes it.
  await db.insert(schema.jobRollupHour).values({
    installationId: ws.installationId,
    hour: lastHour,
    runner: "self-hosted:default",
    provider: "",
    usageType: 0,
    public: 0,
    step: "machine",
    labels: "[]",
    runnerGroupName: "",
    ran: 0,
    jobs: waited.length,
  });
}

describe("waitingWorkspaces", () => {
  test("names a workspace whose routed jobs waited, and leaves the rest out", async () => {
    const stuck = await workspace("waits-stuck");
    await jobs(stuck.installationId, "machine", [...waits(28, 20), ...waits(5, 90)]);
    // Seven gave up after a long wait; the ones cancelled sooner don't count.
    await unstarted(stuck, [...waits(2, 20), ...waits(5, 90), ...waits(9, 12)]);
    await jobs(stuck.installationId, "github", [...waits(5, 16), ...waits(55, 1)]);
    // No runner took any of its jobs.
    const starved = await workspace("waits-starved");
    await unstarted(starved, waits(25, 30));
    const cancelled = await workspace("waits-cancelled");
    await unstarted(cancelled, waits(30, 2));
    // 15 minutes exactly counts; just under doesn't.
    const edge = await workspace("waits-edge");
    await jobs(edge.installationId, "github", waits(20, 15));
    const under = await workspace("waits-under");
    await jobs(under.installationId, "github", waits(500, 14.99));
    // Too few jobs, too small a share, too long ago, and jobs we didn't route.
    const few = await workspace("waits-few");
    await jobs(few.installationId, "machine", waits(19, 60));
    const busy = await workspace("waits-busy");
    await jobs(busy.installationId, "github", [...waits(50, 60), ...waits(201, 1)]);
    const old = await workspace("waits-old");
    await jobs(old.installationId, "machine", waits(50, 60), {
      hour: new Date(lastHour.getTime() - DAY_MS),
    });
    const observed = await workspace("waits-observed");
    await jobs(observed.installationId, "", waits(50, 60));

    expect(await waitingWorkspaces(db, at)).toEqual([
      { workspaceId: stuck.id, jobs: 100, over15m: 45, over1h: 10, neverRan: 7, step: "machine" },
      { workspaceId: starved.id, jobs: 25, over15m: 25, over1h: 0, neverRan: 25, step: "machine" },
      { workspaceId: edge.id, jobs: 20, over15m: 20, over1h: 0, neverRan: 0, step: "github" },
    ]);
  });

  test("leaves out test accounts", async () => {
    const [flagged] = await waitingWorkspaces(db, at);
    const [install] = (await db.select().from(schema.githubInstallation)).filter(
      (row) => row.accountLogin === "waits-stuck",
    );
    expect(install).toBeDefined();
    const left = await waitingWorkspaces(db, at, [install!.accountId]);
    expect(left.map((row) => row.workspaceId)).not.toContain(flagged!.workspaceId);
    expect(left).toHaveLength(2);
  });
});

describe("pingWaitingWorkspaces", () => {
  test("runs once an hour and waits a day before naming a workspace again", async () => {
    expect(await pingWaitingWorkspaces(env, db, new Date(at.getTime() - 15 * MINUTE))).toBe(0);
    expect(await pingWaitingWorkspaces(env, db, at)).toBe(3);

    const [stuck] = await waitingWorkspaces(db, at);
    const key = (day: string) => pingKey({ kind: "long_waits", day, ...stuck! })!;
    // Pinged late yesterday: still quiet after midnight.
    await db
      .insert(schema.operatorPingSent)
      .values({ key: key("2030-01-01"), sentAt: new Date(at.getTime() - 14 * HOUR_MS) });
    expect(await pingWaitingWorkspaces(env, db, at)).toBe(2);
    // Pinged over a day ago: told again.
    await db
      .update(schema.operatorPingSent)
      .set({ sentAt: new Date(at.getTime() - DAY_MS - HOUR_MS) });
    expect(await pingWaitingWorkspaces(env, db, at)).toBe(3);
  });

  test("says how many waited, for what, and links the workspace", async () => {
    const [stuck, , edge] = await waitingWorkspaces(db, at);
    const render = (waits: typeof stuck) =>
      renderOperatorPing(
        db,
        { kind: "long_waits", day: "2030-01-02", ...waits! },
        at.getTime(),
        () => loadExclusions(db, []),
        "https://app.example.com",
      );
    expect(await render(stuck)).toBe(
      `:hourglass_flowing_sand: *<https://app.example.com/admin/workspaces/${stuck!.workspaceId}|waits-stuck>* may be having trouble: 45 of 100 routed jobs (45%) waited over 15 minutes in the last 24 hours, mostly for self-hosted machines. 10 waited over an hour. 7 never started.`,
    );
    expect(await render(edge)).toMatch(/mostly for GitHub-hosted runners\.$/);
    expect(await render({ ...stuck!, workspaceId: "gone" })).toBeNull();
  });
});

import { eq } from "drizzle-orm";
import { recordEvent } from "../ingest/activity-log.ts";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { app } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { jobRollupFlush } from "../ingest/job-rollup.ts";
import { forgetInstallation, forgetInstallationTask } from "./admin-delete.ts";
import { recordOutcomes } from "./health-issues.ts";
import type { InstallationTask } from "../github/installation-queue.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { accessEnv, accessJwt } from "../testing-access.ts";

const uninstalled = vi.hoisted(() => [] as number[]);
vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  deleteInstallation: async (_env: unknown, installationId: number) => {
    uninstalled.push(installationId);
  },
}));

let env: Env;
const purgedMachines: string[] = [];
const purgedRouters: string[] = [];

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    ...accessEnv,
    // Durable Objects aren't in the test env.
    MACHINE_LINK: {
      getByName: (id: string) => ({ purge: async () => void purgedMachines.push(id) }),
    } as unknown as Env["MACHINE_LINK"],
    ROUTER: {
      getByName: (id: string) => ({ purge: async () => void purgedRouters.push(id) }),
    } as unknown as Env["ROUTER"],
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function del(path: string, cookie: string, body?: unknown) {
  const headers = new Headers({ cookie, "Cf-Access-Jwt-Assertion": await accessJwt() });
  if (body) headers.set("content-type", "application/json");
  return app.request(
    `/api/admin${path}`,
    { method: "DELETE", headers, body: body ? JSON.stringify(body) : undefined },
    env,
  );
}

const operator = () => testing.signInOperator(env);

let seq = 0;

// A signed-up test user with a workspace holding everything onboarding and a few jobs create.
async function onboardedUser() {
  seq += 1;
  const signedIn = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(
    env,
    signedIn.cookie,
    `Test ${seq}`,
    `test-${seq}`,
  );
  const db = createDb(env.DB);
  const installationId = 7000 + seq;
  const machineId = `delete-machine-${seq}`;
  const runnerId = `delete-runner-${seq}`;
  const jobId = 990_000 + seq;
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: installationId,
    accountLogin: `tester-${seq}`,
    accountType: "User",
  });
  await testing.useInstallation(env, workspace.id, installationId);
  await db.insert(schema.githubRepository).values({
    id: installationId,
    installationId,
    fullName: `tester-${seq}/app`,
    private: true,
    githubStateAt: new Date(),
  });
  // Their laptop, which is theirs (#318), and a runner adopted from the install, which is the
  // workspace's.
  await db.insert(schema.machine).values([
    { id: machineId, name: "laptop", userId: signedIn.user.id },
    {
      id: runnerId,
      workspaceId: workspace.id,
      name: "mini",
      source: "github",
      sharing: "anyone",
      installationId,
      githubRunnerId: seq,
    },
  ]);
  await db.insert(schema.workflowJob).values({
    id: jobId,
    installationId,
    repositoryId: installationId,
    repositoryFullName: `tester-${seq}/app`,
    runId: jobId,
    runAttempt: 1,
    kind: "job",
    name: "test",
    labels: ["ubuntu-latest"],
    headSha: "abc",
    status: "completed",
    conclusion: "success",
    machineId,
    githubCreatedAt: new Date(),
  });
  await recordEvent(db, { workspaceId: workspace.id, jobId, type: "job.routed", data: {} });
  await recordOutcomes(db, [
    { key: `task:job-rollup:${installationId}`, kind: "task", error: new Error("failed") },
    { key: `lost:run-history:${installationId}`, kind: "lost", error: new Error("failed") },
  ]);
  return { ...signedIn, workspace, installationId, machineId, runnerId };
}

// Rows anywhere in D1 that still point at what was deleted.
async function leftovers(ids: { userId?: string; workspaceId: string; installationId: number }) {
  const one = async (sql: string, value: string | number) =>
    (await env.DB.prepare(sql).bind(value).first<{ n: number }>())!.n;
  const counts: Record<string, number> = {
    workspace: await one("select count(*) n from workspace where id = ?", ids.workspaceId),
    members: await one(
      "select count(*) n from workspace_member where workspace_id = ?",
      ids.workspaceId,
    ),
    machines: await one("select count(*) n from machine where workspace_id = ?", ids.workspaceId),
    activity: await one(
      "select count(*) n from activity_event where workspace_id = ?",
      ids.workspaceId,
    ),
    activeSessions: await one(
      "select count(*) n from session where active_workspace_id = ?",
      ids.workspaceId,
    ),
    installation: await one(
      "select count(*) n from github_installation where id = ?",
      ids.installationId,
    ),
    repos: await one(
      "select count(*) n from github_repository where installation_id = ?",
      ids.installationId,
    ),
    jobs: await one(
      "select count(*) n from workflow_job where installation_id = ?",
      ids.installationId,
    ),
    healthIssues: await one(
      "select count(*) n from health_issue where key like '%:' || ?",
      ids.installationId,
    ),
  };
  if (ids.userId) {
    counts.user = await one('select count(*) n from "user" where id = ?', ids.userId);
    counts.sessions = await one("select count(*) n from session where user_id = ?", ids.userId);
    counts.accounts = await one("select count(*) n from account where user_id = ?", ids.userId);
    counts.ownMachines = await one("select count(*) n from machine where user_id = ?", ids.userId);
  }
  return counts;
}

const none = (counts: Record<string, number>) =>
  Object.fromEntries(Object.keys(counts).map((key) => [key, 0]));

describe("operator deletes", () => {
  test("deleting a workspace and uninstalling the App leaves nothing behind", async () => {
    const op = await operator();
    const tester = await onboardedUser();
    const res = await del(`/workspaces/${tester.workspace.id}`, op.cookie, {
      uninstallGitHubApp: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      workspace: {
        id: tester.workspace.id,
        name: `Test ${seq}`,
        machines: 1,
        uninstalled: [`tester-${seq}`],
        forgotten: [],
      },
    });
    expect(uninstalled).toContain(tester.installationId);
    expect(purgedMachines).toContain(tester.runnerId);
    expect(purgedRouters).toContain(tester.workspace.id);
    const counts = await leftovers({
      workspaceId: tester.workspace.id,
      installationId: tester.installationId,
    });
    expect(counts).toEqual(none(counts));
    // The member's own laptop isn't the workspace's to delete (#318).
    expect(purgedMachines).not.toContain(tester.machineId);
    const laptop = await env.DB.prepare("select user_id from machine where id = ?")
      .bind(tester.machineId)
      .first<{ user_id: string }>();
    expect(laptop?.user_id).toBe(tester.user.id);
  });

  test("without uninstalling, the install is forgotten until GitHub mentions it again", async () => {
    const op = await operator();
    const tester = await onboardedUser();
    const res = await del(`/workspaces/${tester.workspace.id}`, op.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      workspace: { uninstalled: [], forgotten: [`tester-${seq}`] },
    });
    expect(uninstalled).not.toContain(tester.installationId);
    const counts = await leftovers({
      workspaceId: tester.workspace.id,
      installationId: tester.installationId,
    });
    expect(counts).toEqual(none(counts));
    expect((await del(`/workspaces/${tester.workspace.id}`, op.cookie)).status).toBe(404);
  });

  test("deleting a user takes their own workspaces and sign-in with them", async () => {
    const op = await operator();
    const tester = await onboardedUser();
    const res = await del(`/users/${tester.user.id}`, op.cookie, { uninstallGitHubApp: true });
    expect(res.status).toBe(200);
    // Their laptop goes with them, socket closed first.
    expect(purgedMachines).toContain(tester.machineId);
    const counts = await leftovers({
      userId: tester.user.id,
      workspaceId: tester.workspace.id,
      installationId: tester.installationId,
    });
    expect(counts).toEqual(none(counts));
    // Their old cookie no longer signs in.
    expect((await testing.call(env, "/workspaces/current", tester.cookie)).status).toBe(401);
  });

  test("refuses a user who shares a workspace, and changes nothing", async () => {
    const op = await operator();
    const tester = await onboardedUser();
    const teammate = await testing.joinWorkspace(env, tester.workspace.id, "member");
    const res = await del(`/users/${teammate.user.id}`, op.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: {
        code: "USER_HAS_SHARED_WORKSPACES",
        details: { workspaces: [{ id: tester.workspace.id, name: `Test ${seq}` }] },
      },
    });
    const row = await env.DB.prepare('select count(*) n from "user" where id = ?')
      .bind(teammate.user.id)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  test("needs an operator, and never deletes the caller", async () => {
    const op = await operator();
    const regular = await testing.signIn(env);
    expect((await del(`/users/${op.user.id}`, regular.cookie)).status).toBe(403);
    expect((await del(`/users/${op.user.id}`, op.cookie)).status).toBe(400);
    expect((await del("/users/missing", op.cookie)).status).toBe(404);
    expect(
      (await del("/workspaces/missing", op.cookie, { uninstallGitHubApp: "yes" })).status,
    ).toBe(400);
  });
});

describe("an uninstall that takes too long", () => {
  // Finished jobs on three days, each costing 1,000.
  async function busy() {
    const tester = await onboardedUser();
    const db = createDb(env.DB);
    const { installationId } = tester;
    for (const daysAgo of [1, 2, 2, 3])
      await db.insert(schema.jobTiming).values({
        id: (jobs += 1),
        installationId,
        repositoryId: 1,
        repositoryFullName: "acme/api",
        runId: jobs,
        runAttempt: 1,
        name: "test",
        labels: ["ubuntu-latest"],
        conclusion: "success",
        runnerName: "runner",
        startedAt: new Date(Date.now() - daysAgo * DAY_MS - 60_000),
        completedAt: new Date(Date.now() - daysAgo * DAY_MS),
        usageType: 1,
        provider: "mock",
        costMicros: 1_000,
      });
    const queued: InstallationTask[] = [];
    const INSTALLATION_TASKS = {
      send: async (task: InstallationTask) => void queued.push(task),
    } as unknown as Env["INSTALLATION_TASKS"];
    return { ...tester, db, queued, env: { ...env, INSTALLATION_TASKS } };
  }
  let jobs = 880_000;
  const jobsLeft = async (id: number) =>
    (
      await createDb(env.DB)
        .select({ id: schema.jobTiming.id })
        .from(schema.jobTiming)
        .where(eq(schema.jobTiming.installationId, id))
    ).length;

  test("deletes the workspace at once and queues the rest, counting each cost once", async () => {
    const { workspace, installationId, db, queued, env } = await busy();
    // Each look at the clock is half a minute later, so every call stops after a day of jobs.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 30_000));
    try {
      await forgetInstallation(env, db, installationId);
      const task = { kind: "forget-installation", installationId };
      expect(queued).toEqual([task]);
      expect(
        await db.select().from(schema.workspace).where(eq(schema.workspace.id, workspace.id)),
      ).toEqual([]);
      expect(await jobsLeft(installationId)).toBe(3);
      let tasks = 0;
      while (queued.pop()) {
        await forgetInstallationTask(env, installationId);
        expect((tasks += 1)).toBeLessThan(10);
      }
    } finally {
      clock.mockRestore();
    }
    const counts = await leftovers({ workspaceId: workspace.id, installationId });
    expect(counts).toEqual(none(counts));
    expect(await jobsLeft(installationId)).toBe(0);
    const costs = await db
      .select({ jobs: schema.costDay.jobs, costMicros: schema.costDay.costMicros })
      .from(schema.costDay)
      .where(eq(schema.costDay.installationId, installationId))
      .orderBy(schema.costDay.day);
    expect(costs).toEqual([
      { jobs: 1, costMicros: 1_000 },
      { jobs: 2, costMicros: 2_000 },
      { jobs: 1, costMicros: 1_000 },
    ]);
    const rolledUp = await db
      .select({ jobs: schema.jobRollupDay.jobs })
      .from(schema.jobRollupDay)
      .where(eq(schema.jobRollupDay.installationId, installationId))
      .orderBy(schema.jobRollupDay.day);
    expect(rolledUp).toEqual([{ jobs: 1 }, { jobs: 2 }, { jobs: 1 }]);
  });

  test("an error once the workspace is gone queues the rest instead of failing", async () => {
    const { workspace, installationId, db, queued, env } = await busy();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const batch = db.$client.batch.bind(db.$client);
    const failing = vi.spyOn(db.$client, "batch").mockImplementation(async (statements) => {
      if (failing.mock.calls.length > 1) throw new Error("the database went away");
      return batch(statements) as never;
    });
    await forgetInstallation(env, db, installationId);
    failing.mockRestore();
    warn.mockRestore();
    expect(queued).toEqual([{ kind: "forget-installation", installationId }]);
    expect(await jobsLeft(installationId)).toBe(4);
    await forgetInstallationTask(env, installationId);
    const counts = await leftovers({ workspaceId: workspace.id, installationId });
    expect(counts).toEqual(none(counts));
    expect(queued).toHaveLength(1);
  });

  test("a task leaves an installation that has a workspace again", async () => {
    const { installationId, queued, env } = await busy();
    await forgetInstallationTask(env, installationId);
    expect(await jobsLeft(installationId)).toBe(4);
    expect(queued).toEqual([]);
  });

  test("saves no history once another delete has taken the workspace", async () => {
    const { workspace, installationId, db } = await busy();
    const late = await jobRollupFlush(db, installationId);
    await db.delete(schema.workspace).where(eq(schema.workspace.id, workspace.id));
    await db.$client.batch(late);
    const days = await db
      .select()
      .from(schema.jobRollupDay)
      .where(eq(schema.jobRollupDay.installationId, installationId));
    expect(late).not.toEqual([]);
    expect(days).toEqual([]);
  });
});

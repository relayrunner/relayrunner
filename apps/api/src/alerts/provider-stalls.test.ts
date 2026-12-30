import type { OpenAlert } from "@relayrunner/api-types";
import { beforeEach, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { recordOutcomes, takeHealthAlerts } from "../operator/health-issues.ts";
import { machineIssue } from "../operator/machine-issues.ts";
import {
  type JobSignal,
  type LabelHealth,
  stalledRunners,
  sweepProviderHealth,
  updateHealth,
} from "../routing/provider-health.ts";
import * as testing from "../testing.ts";
import { openAlerts, openIssues } from "./open-alerts.ts";
import { recordStalls } from "./provider-stalls.ts";
import { alertWorkspaces } from "./workspace-alerts.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const start = Date.UTC(2030, 0, 2, 12);
const DEPOT = "depot-ubuntu-24.04";

let env: Env;
let db: Db;
let cookie: string;
let workspace: { id: string; installationId: number };
let states: Map<string, LabelHealth>;
let isRouterDown: boolean;
let asked: JobSignal[];
const send = vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
  messageId: "m",
}));

beforeEach(async () => {
  states = new Map();
  isRouterDown = false;
  asked = [];
  // The Router's own rules over a plain map.
  const router = {
    updateHealth: async (jobs: JobSignal[], now: number) => {
      if (isRouterDown) throw new Error("unreachable");
      asked = jobs;
      for (const [id, state] of updateHealth(states, jobs, now))
        if (state) states.set(id, state);
        else states.delete(id);
      return stalledRunners(states, now);
    },
    clearHealth: async () => states.clear(),
  };
  env = {
    ...(await testing.createTestEnv()),
    EMAIL: { send } as unknown as SendEmail,
    ROUTER: { getByName: () => router },
  } as unknown as Env;
  db = createDb(env.DB);
  const signedIn = await testing.signIn(env);
  const created = await testing.createWorkspace(env, signedIn.cookie, "Acme", "acme");
  ({ workspace, cookie } = created);
  send.mockClear(); // The welcome email.
});

let ids = 7_000_000;
/** A job on `label` queued at `queuedAt`, picked up a minute later when `isStarted`. */
async function job(
  queuedAt: number,
  {
    label = DEPOT,
    isStarted = false,
    ...row
  }: { label?: string; isStarted?: boolean } & Partial<typeof schema.jobTiming.$inferInsert> = {},
) {
  const id = (ids += 1);
  await db.insert(schema.jobTiming).values({
    id,
    installationId: workspace.installationId,
    repositoryId: 1,
    repositoryFullName: "acme/api",
    runId: id,
    runAttempt: 1,
    name: "test",
    labels: [label],
    queuedAt: new Date(queuedAt),
    ...(isStarted && {
      runnerName: "depot-1",
      startedAt: new Date(queuedAt + MIN),
      completedAt: new Date(queuedAt + 2 * MIN),
      conclusion: "success",
    }),
    createdAt: new Date(queuedAt),
    updatedAt: new Date(queuedAt),
    ...row,
  });
}

/** A routed job: its timing row, and the workflow_job row with GitHub's status. */
async function routedJob(queuedAt: number, status: string, row: Parameters<typeof job>[1] = {}) {
  const id = (ids += 1);
  await job(queuedAt, { id, ...row });
  await db.insert(schema.workflowJob).values({
    id,
    installationId: workspace.installationId,
    repositoryId: 1,
    repositoryFullName: "acme/api",
    runId: id,
    runAttempt: 1,
    kind: "job",
    headSha: "abc",
    name: "test",
    labels: [row.label ?? DEPOT],
    status,
    githubCreatedAt: new Date(queuedAt),
  });
}

/** One 15-minute check and the emails it sends. */
async function sweep(now: number) {
  send.mockClear();
  await sweepProviderHealth(env, now);
  await alertWorkspaces(env, db, await takeHealthAlerts(db, new Date(now)), new Date(now));
  return send.mock.calls.map(([message]) => message);
}

async function alerts() {
  const response = await testing.call(env, `/workspaces/${workspace.id}/alerts`, cookie);
  expect(response.status).toBe(200);
  return ((await response.json()) as { alerts: OpenAlert[] }).alerts;
}

test("emails once when a provider stops starting jobs, one email for all its runner types", async () => {
  await job(start - 25 * MIN);
  await job(start - 20 * MIN);
  expect(await sweep(start)).toEqual([]);
  expect(await alerts()).toEqual([]);

  await job(start - 12 * MIN);
  for (const waited of [25, 20, 12])
    await job(start - waited * MIN, { label: "depot-ubuntu-22.04" });
  const [email, ...rest] = await sweep(start);
  expect(rest).toEqual([]);
  expect(email!.subject).toBe("Depot isn't starting your jobs (Acme)");
  expect(email!.text).toContain("depot-ubuntu-22.04 and depot-ubuntu-24.04");
  expect(await sweep(start + 15 * MIN)).toEqual([]);

  expect(await alerts()).toEqual([
    {
      kind: "provider-stalled",
      title: "Depot isn't starting your jobs",
      detail: expect.stringContaining("Check Depot's status page"),
      since: new Date(start).toISOString(),
      url: expect.stringMatching(/\/router\?workspace=acme$/),
    },
  ]);
});

test("says when jobs across the platform aren't starting there either", async () => {
  for (const waited of [25, 20, 12]) await job(start - waited * MIN);
  // Six other accounts: half of each one's jobs got going, the rest were cancelled while they waited or
  // RelayRunner took them over.
  for (let account = 1; account <= 6; account += 1) {
    const installationId = workspace.installationId! * 100 + account;
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: `other-org-${account}`,
      accountType: "Organization",
    });
    await job(start - 60 * MIN, { installationId, isStarted: true });
    await job(start - 60 * MIN, {
      installationId,
      conclusion: "cancelled",
      completedAt: new Date(start - 30 * MIN),
      ...(account % 2 && {
        runnerName: "relayrunner-move-1",
        startedAt: new Date(start - 31 * MIN),
        conclusion: "failure",
      }),
    });
  }
  const [email] = await sweep(start);
  expect(email!.text).toContain(
    "across RelayRunner, more than 20% of jobs on the same kind of Depot",
  );
  expect(JSON.stringify(await alerts())).toContain("across RelayRunner, more than 20% of jobs");
});

test("names a low balance as the likely cause on Runloft", async () => {
  for (const waited of [25, 20, 12])
    await job(start - waited * MIN, { label: "runloft-ubuntu-24.04-4cpu" });
  const [email] = await sweep(start);
  expect(email!.subject).toBe("Runloft isn't starting your jobs (Acme)");
  expect(email!.text).toContain("A low Runloft balance is a likely cause");
});

test("clears once a job starts, and stays open while the Router can't be asked", async () => {
  for (const waited of [25, 20, 12]) await job(start - waited * MIN);
  await sweep(start);
  isRouterDown = true;
  await sweep(start + 15 * MIN);
  expect(await alerts()).toHaveLength(1);

  isRouterDown = false;
  await job(start + 16 * MIN, { isStarted: true });
  await sweep(start + 30 * MIN);
  expect(await alerts()).toEqual([]);
});

test("clears by itself a day after jobs stopped going there, without a reminder", async () => {
  for (const waited of [25, 20, 12]) await job(start - waited * MIN);
  await sweep(start);
  expect(await sweep(start + 2 * DAY)).toEqual([]);
  expect(await alerts()).toEqual([]);
});

test("reads one row for all the jobs that got going, and every job that didn't", async () => {
  for (const waited of [38, 36, 34, 32, 30]) await job(start - waited * MIN, { isStarted: true });
  await job(start - 28 * MIN, { conclusion: "skipped", completedAt: new Date(start - 27 * MIN) });
  // Never picked up, failed in setup, and taken over by our own runner.
  await job(start - 28 * MIN);
  await job(start - 20 * MIN, { isStarted: true, conclusion: "failure", ranSteps: false });
  await job(start - 18 * MIN, {
    id: 5,
    isStarted: true,
    startedAt: new Date(start - 6 * MIN),
    completedAt: new Date(start - 5 * MIN),
    runnerName: "relayrunner-move-5",
  });
  expect(await sweep(start)).toHaveLength(1);
  expect(asked.filter((signal) => signal.startedAt !== null)).toEqual([
    expect.objectContaining({ startedAt: start - 29 * MIN, missed: false }),
  ]);
  expect(asked.filter((signal) => signal.missed)).toHaveLength(3);
  expect([...states.values()]).toMatchObject([{ misses: 3 }]);
});

test("a job held by an approval or a concurrency group didn't miss", async () => {
  await routedJob(start - 25 * MIN, "waiting");
  await routedJob(start - 20 * MIN, "waiting");
  await routedJob(start - 12 * MIN, "pending");
  expect(await sweep(start)).toEqual([]);
  expect(states.size).toBe(0);
});

test("routed jobs that finished without a runner still miss", async () => {
  for (const waited of [25, 24, 23])
    await routedJob(start - waited * MIN, "completed", {
      conclusion: "cancelled",
      completedAt: new Date(start - MIN),
    });
  expect(await sweep(start)).toHaveLength(1);
});

test("a job that ran its steps and failed got going", async () => {
  for (const waited of [28, 25, 22]) await job(start - waited * MIN);
  await job(start - 11 * MIN, { isStarted: true, conclusion: "failure", ranSteps: true });
  expect(await sweep(start)).toEqual([]);
  expect(states.size).toBe(0);
});

test('"Try again now" clears the alert', async () => {
  for (const waited of [25, 20, 12]) await job(start - waited * MIN);
  await sweep(start);
  const path = `/workspaces/${workspace.id}/provider-health/depot/${DEPOT}`;
  expect((await testing.call(env, path, cookie, undefined, "DELETE")).status).toBe(200);
  expect(await alerts()).toEqual([]);
});

test("open alerts cover the workspace's other problems, for its members only", async () => {
  await db.insert(schema.machine).values({
    id: "m1",
    userId: (await db.select({ id: schema.user.id }).from(schema.user))[0]!.id,
    name: "build-box",
    os: "linux",
    arch: "x64",
    sharing: "anyone",
  });
  const over = JSON.stringify({ window: "day", limit: 1000 });
  const at = (minutes: number) => new Date(start + minutes * MIN);
  await recordOutcomes(
    db,
    [machineIssue(workspace.id, "m1", "its last 4 jobs failed in setup")],
    at(0),
  );
  await recordOutcomes(
    db,
    [{ key: `long-waits:${workspace.id}`, kind: "long-waits", error: "depot" }],
    at(1),
  );
  await recordOutcomes(
    db,
    [{ key: `usage-limit:${workspace.id}`, kind: "usage-limit", error: over }],
    at(2),
  );
  // Offline in only one check so far, and someone else's.
  await recordOutcomes(db, [
    { key: `offline:${workspace.id}:m1`, kind: "offline", error: "offline" },
    { key: "long-waits:other", kind: "long-waits", error: "depot" },
    { key: "cron:sync", kind: "cron", error: "failed" },
  ]);
  const openAt = (now: number) => openAlerts(env, db, workspace.id, new Date(now));
  const open = await openAt(start + 5 * MIN);
  expect(open.map(({ kind, title }) => [kind, title])).toEqual([
    ["machine-unhealthy", "Jobs keep failing in setup on build-box"],
    ["jobs-waiting", "Jobs have waited a long time for Depot runners"],
    ["usage-limited", "Your workspace passed its limit of 1,000 relays a day"],
  ]);
  expect(open[0]!.detail).toContain("last 4 jobs failed");
  // The daily limit starts over at midnight UTC, though its issue is still open.
  const nextDay = await openAt(start + DAY);
  expect(nextDay.map(({ kind }) => kind)).toEqual(["machine-unhealthy", "jobs-waiting"]);

  const stranger = await testing.signIn(env);
  const path = `/workspaces/${workspace.id}/alerts`;
  expect((await testing.call(env, path, stranger.cookie)).status).toBe(404);
  expect((await testing.call(env, path, "")).status).toBe(401);
});

test("open alerts name a broken integration of this workspace only", async () => {
  const other = await testing.createWorkspace(env, cookie, "stalls-other", "stalls-other");
  const ids = [workspace.id, other.workspace.id];
  await db.insert(schema.providerConnection).values(
    ids.map((workspaceId) => ({
      workspaceId,
      provider: "depot",
      token: "sealed",
      tokenHint: "abcd",
      options: {},
      failure: "token_rejected" as const,
    })),
  );
  await recordOutcomes(
    db,
    ids.map((id) => ({
      key: `integration:provider-token:${id}:depot`,
      kind: "integration" as const,
      error: "Depot rejected its API token",
    })),
  );
  expect((await alerts()).map(({ kind }) => kind)).toEqual(["provider-token"]);
});

test.skipIf(testing.onPostgres)(
  "reads a workspace's issues by key, never the whole table",
  async () => {
    const { sql, params } = openIssues(db, workspace.id).toSQL();
    const plan = await env.DB.prepare(`explain query plan ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    expect(plan.results.map(({ detail }) => detail)).toEqual([
      expect.stringMatching(/^SCAN start VIRTUAL TABLE/),
      expect.stringMatching(/^SEARCH health_issue USING INDEX \S+ \(key>\? AND key<\?\)/),
    ]);
  },
);

test("a provider down for over 100 runner types still reaches the email and clears", async () => {
  const labels = Array.from({ length: 120 }, (_, index) => `depot-ubuntu-24.04-${index}`);
  const stalled = labels.map((label) => ({
    workspaceId: workspace.id,
    runner: { key: "depot" as const, label, misses: 3 },
  }));
  await recordStalls(db, stalled, new Set(), new Date(start));
  await alertWorkspaces(env, db, await takeHealthAlerts(db, new Date(start)));
  expect(send).toHaveBeenCalledTimes(1);
  await recordStalls(db, [], new Set(), new Date(start + MIN));
  expect(await alerts()).toEqual([]);
});

import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { createDb, type Db, schema } from "../db/index.ts";
import { forgetLiveRows, storesJob, storesRun } from "./live-rows.ts";
import { forgetReportCache } from "../report-cache.ts";
import * as testing from "../testing.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;
type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const INSTALLATION = 9_401;
const REPO = 94_010;
const now = Date.UTC(2030, 4, 20, 12);
let db: Db;
let d1: D1Database;

const pick = (id: number, workflowName: string, ageMs: number) => ({
  id,
  installationId: INSTALLATION,
  repositoryId: REPO,
  repositoryFullName: "acme/app",
  runId: id,
  runAttempt: 1,
  kind: "pick" as const,
  workflowName,
  name: "relay",
  labels: ["relayrunner"],
  headSha: "abc",
  status: "completed",
  githubCreatedAt: new Date(now - ageMs),
});

beforeAll(async () => {
  d1 = (await testing.createTestEnv()).DB;
  db = createDb(d1);
  await db.insert(schema.githubInstallation).values({
    id: INSTALLATION,
    accountId: INSTALLATION,
    accountLogin: "acme",
    accountType: "User",
  });
  await db.insert(schema.machine).values({
    id: "added-mini",
    name: "mini",
    source: "github",
    sharing: "anyone",
    installationId: INSTALLATION,
  });
  // A relay in "CI" two days ago, and one in "Nightly" a month ago.
  await db
    .insert(schema.workflowJob)
    .values([pick(940_001, "CI", 2 * 86_400_000), pick(940_002, "Nightly", 30 * 86_400_000)]);
});

afterEach(() => forgetLiveRows());

function job(labels: string[], runner?: { name: string; group: string }): JobMessage {
  return {
    event: "workflow_job",
    deliveryId: "d-1",
    action: runner ? "in_progress" : "queued",
    installationId: INSTALLATION,
    receivedAt: new Date(now).toISOString(),
    repository: { id: REPO, fullName: "acme/app" },
    job: {
      id: 1,
      runId: 2,
      runAttempt: 1,
      name: "test",
      workflowName: "CI",
      status: runner ? "in_progress" : "queued",
      conclusion: null,
      labels,
      headBranch: "main",
      headSha: "abc",
      runnerName: runner?.name ?? null,
      runnerGroupName: runner?.group ?? null,
      createdAt: new Date(now).toISOString(),
    },
  };
}

function run(
  workflowName: string,
  action = "requested",
  conclusion: string | null = null,
  id = 3,
  runAttempt = 1,
): RunMessage {
  return {
    event: "workflow_run",
    deliveryId: "d-2",
    action,
    installationId: INSTALLATION,
    receivedAt: new Date(now).toISOString(),
    repository: { id: REPO, fullName: "acme/app" },
    run: {
      id,
      runAttempt,
      workflowName,
      workflowId: 1,
      workflowPath: ".github/workflows/ci.yml",
      defaultBranch: "main",
      displayTitle: "Fix",
      event: "push",
      actorLogin: "octo",
      startedBy: null,
      triggeredBy: null,
      headBranch: "main",
      headSha: "abc",
      pullRequestNumber: null,
      headCommitMessage: null,
      status: action === "completed" ? "completed" : "queued",
      conclusion,
      htmlUrl: null,
      runStartedAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    },
  };
}

describe("storesJob", () => {
  test("keeps picks and jobs in a run with one", async () => {
    expect(await storesJob(db, job(["ubuntu-latest"]), true)).toBe(true);
  });

  test("keeps jobs on RelayRunner's own labels", async () => {
    expect(await storesJob(db, job(["rr-0123456789ab"]), false)).toBe(true);
    expect(await storesJob(db, job(["self-hosted", "rr-runner-0a1b2c3d"]), false)).toBe(true);
  });

  test("keeps a job a runner added from GitHub took", async () => {
    const running = job(["self-hosted"], { name: "mini", group: "Default" });
    expect(await storesJob(db, running, false)).toBe(true);
  });

  test("reuses the added runners once the webhook that read them has ended", async () => {
    let ended = false;
    const prepare = (sql: string) => {
      if (ended) throw new Error("its connection is gone");
      return d1.prepare(sql);
    };
    const running = job(["self-hosted"], { name: "mini", group: "Default" });
    const first = createDb({ prepare } as D1Database);
    expect(await storesJob(first, running, false)).toBe(true);
    ended = true;
    expect(await storesJob(db, running, false)).toBe(true);
  });

  test("keeps jobs on a provider some order limits, even with no relay", async () => {
    const orders = (steps: object[]) => JSON.stringify({ steps: [...steps, { key: "machine" }] });
    await db.insert(schema.workspace).values({
      id: "w-limited",
      installationId: INSTALLATION,
      name: "Acme",
      slug: "acme-limited",
      runnerOrder: orders([{ key: "depot", maxRunning: { vcpus: 32 } }]),
    });
    await db.insert(schema.routerConfig).values({
      workspaceId: "w-limited",
      name: "lite",
      runnerOrder: orders([{ key: "blacksmith", maxRunning: { jobs: 5 } }]),
      updatedAt: new Date(now),
    });
    const depot = job(["depot-ubuntu-24.04-4"]);
    expect(await storesJob(db, depot, false)).toBe(true);
    expect(await storesJob(db, job(["blacksmith-4vcpu-ubuntu-2404"]), false)).toBe(true);
    expect(await storesJob(db, job(["ubuntu-latest"]), false)).toBe(false);
    // It uses nothing until someone approves it.
    const waiting = { ...depot, job: { ...depot.job, status: "waiting" } };
    expect(await storesJob(db, waiting, false)).toBe(false);
    await db.delete(schema.workspace);
  });

  test("always stores a finished job", async () => {
    const done = job(["ubuntu-latest"]);
    expect(await storesJob(db, { ...done, action: "completed" }, false)).toBe(true);
  });

  test("leaves other runners' jobs in runs with no relay for completed", async () => {
    expect(await storesJob(db, job(["ubuntu-latest"]), false)).toBe(false);
    const hosted = job(["ubuntu-latest"], { name: "GitHub Actions 12", group: "GitHub Actions" });
    expect(await storesJob(db, hosted, false)).toBe(false);
    const other = job(["self-hosted"], { name: "someone-else", group: "Default" });
    expect(await storesJob(db, other, false)).toBe(false);
  });
});

describe("storesRun", () => {
  test("stores a requested run only for a workflow that routed in the last week", async () => {
    expect(await storesRun(db, run("CI"), now)).toBe(true);
    expect(await storesRun(db, run("Nightly"), now)).toBe(false);
    expect(await storesRun(db, run("Lint"), now)).toBe(false);
    // A re-run of a run that routed, whatever its workflow.
    expect(await storesRun(db, run("Nightly", "requested", null, 940_002, 2), now)).toBe(true);
  });

  test("finds a workflow routed since the week of picks that isolates share was read", async () => {
    const copies = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (request: Request) => copies.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => void copies.set(request.url, response),
      },
    });
    try {
      expect(await storesRun(db, run("Deploy"), now)).toBe(false);
      expect(copies.size).toBe(1);
      await db.insert(schema.workflowJob).values(pick(940_003, "Deploy", -30 * 60_000));
      // Another isolate, an hour on: the week comes from the shared copy.
      forgetLiveRows();
      forgetReportCache();
      const later = now + 3_600_000;
      expect(await storesRun(db, run("Deploy"), later)).toBe(true);
      expect(await storesRun(db, run("CI"), later)).toBe(true);
      expect(await storesRun(db, run("Nightly"), later)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      forgetReportCache();
      await db.delete(schema.workflowJob).where(eq(schema.workflowJob.id, 940_003));
    }
  });

  test("always stores a finished run, but a skipped one only when its row is there", async () => {
    expect(await storesRun(db, run("Lint", "completed", "success"), now)).toBe(true);
    expect(await storesRun(db, run("Lint", "completed", "skipped", 940_100), now)).toBe(false);
    await db.insert(schema.workflowRun).values({
      id: 940_101,
      runAttempt: 1,
      installationId: INSTALLATION,
      repositoryId: REPO,
      repositoryFullName: "acme/app",
      event: "push",
      headSha: "abc",
      status: "queued",
      githubUpdatedAt: new Date(now),
    });
    expect(await storesRun(db, run("CI", "completed", "skipped", 940_101), now)).toBe(true);
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";
import { settleUnfinishedJobs, UNFINISHED_AFTER_MS } from "./unfinished-jobs.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

const HOUR = 60 * 60_000;

let env: Env;
let now: number;
// What GitHub answers for each job id; a missing id is a 404.
let github: Map<number, Record<string, unknown>>;
let asked: number[];

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  now = Date.now();
  github = new Map();
  asked = [];
  env = await createTestEnv();
  await env.DB.prepare(
    "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (7, 10, 'octo', 'Organization', ?1, ?1)",
  )
    .bind(now)
    .run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const id = Number(new URL(String(input)).pathname.split("/").pop());
      asked.push(id);
      const job = github.get(id);
      return job ? Response.json(job) : new Response("", { status: 404 });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

const db = () => createDb(env.DB);

// An open job_timing row first seen `ageMs` ago, running when `started`.
async function openJob(id: number, ageMs: number, started = true) {
  const at = new Date(now - ageMs);
  await db()
    .insert(schema.jobTiming)
    .values({
      id,
      installationId: 7,
      repositoryId: 1,
      repositoryFullName: "octo/app",
      runId: 100,
      runAttempt: 1,
      workflowName: "ci",
      name: `job ${id}`,
      labels: ["provider-2vcpu"],
      runnerName: started ? "provider-runner" : null,
      queuedAt: at,
      startedAt: started ? at : null,
      createdAt: at,
      updatedAt: at,
    });
}

// GitHub's REST answer for a job.
function githubJob(id: number, status: string, conclusion: string | null = null) {
  const at = new Date(now - 20 * HOUR).toISOString();
  return {
    id,
    run_id: 100,
    run_attempt: 1,
    name: `job ${id}`,
    workflow_name: "ci",
    status,
    conclusion,
    labels: ["provider-2vcpu"],
    head_sha: "abc",
    runner_name: "provider-runner",
    created_at: at,
    started_at: at,
    completed_at: status === "completed" ? new Date(now - 19 * HOUR).toISOString() : null,
    steps: [],
  };
}

const row = async (id: number) =>
  (await db().select().from(schema.jobTiming).where(eq(schema.jobTiming.id, id)))[0];

describe("settleUnfinishedJobs", () => {
  test("finishes a job whose completed webhook never came", async () => {
    await openJob(1, 20 * HOUR);
    github.set(1, githubJob(1, "completed", "success"));
    await settleUnfinishedJobs(env, now);
    const saved = await row(1);
    expect(saved.completedAt).not.toBeNull();
    expect(saved.conclusion).toBe("success");
  });

  test("leaves young jobs alone and asks about one still going once an hour", async () => {
    await openJob(1, 60_000);
    await openJob(2, 3 * HOUR);
    github.set(2, githubJob(2, "in_progress"));
    await settleUnfinishedJobs(env, now);
    expect(asked).toEqual([2]);
    expect((await row(2)).completedAt).toBeNull();

    // Checked just now, so the next sweep skips it.
    await settleUnfinishedJobs(env, now + 15 * 60_000);
    expect(asked).toEqual([2]);
    await settleUnfinishedJobs(env, now + UNFINISHED_AFTER_MS + 60_000);
    // Job 1 is old enough by then, and GitHub no longer has it.
    expect(asked.toSorted()).toEqual([1, 2, 2]);
  });

  test("marks a queued job started when GitHub says it is", async () => {
    await openJob(1, 2 * HOUR, false);
    github.set(1, githubJob(1, "in_progress"));
    await settleUnfinishedJobs(env, now);
    const saved = await row(1);
    expect(saved.startedAt).not.toBeNull();
    expect(saved.completedAt).toBeNull();
  });

  test("drops a job GitHub no longer has", async () => {
    await openJob(1, 2 * HOUR);
    await settleUnfinishedJobs(env, now);
    expect(await row(1)).toBeUndefined();
  });

  test("finishes the routed run's row too", async () => {
    await openJob(1, 20 * HOUR);
    await db()
      .insert(schema.workflowJob)
      .values({
        id: 1,
        installationId: 7,
        repositoryId: 1,
        repositoryFullName: "octo/app",
        runId: 100,
        runAttempt: 1,
        kind: "job",
        name: "job 1",
        labels: ["provider-2vcpu"],
        headSha: "abc",
        status: "in_progress",
        githubCreatedAt: new Date(now - 20 * HOUR),
      });
    github.set(1, githubJob(1, "completed", "failure"));
    await settleUnfinishedJobs(env, now);
    const [routed] = await db()
      .select()
      .from(schema.workflowJob)
      .where(eq(schema.workflowJob.id, 1));
    expect(routed.status).toBe("completed");
    expect(routed.conclusion).toBe("failure");
  });
});

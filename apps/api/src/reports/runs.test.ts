import type { RouteWalk } from "@relayrunner/activity";
import { forgetRecentFailures, logExcerpt, MAX_EXCERPT_CHARS, MAX_LINES } from "./job-failures.ts";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { sql } from "drizzle-orm";
import { numbersIn } from "../db/values.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { DAILY_READ_ROWS } from "./day-reads.ts";
import { withPrior } from "./report-window.ts";
import {
  listRuns,
  performanceReport,
  splitEnvs,
  purgeOldWorkflowRuns,
  waitingMs,
  recordWorkflowRun,
  type PerformanceReport,
} from "./runs.ts";
import type {
  HistoryJob,
  JobTimesReport,
  Run,
  RunHeader,
  RunJob,
  RunFailures,
  RunFilters,
  RunsReport,
} from "@relayrunner/api-types";
import * as testing from "../testing.ts";
import type { ArchivedRun } from "../ingest/archive.ts";
import type { LiveJobs } from "@relayrunner/api-types";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

afterEach(() => vi.unstubAllGlobals());

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const HOUR = 3_600_000;
let workspaces = 0;
let ids = 500_000;

async function connectedWorkspace() {
  workspaces += 1;
  const { cookie: signedIn } = await testing.signIn(env);
  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    `Runs ${workspaces}`,
    `runs-${workspaces}`,
  );
  const installationId = 8000 + workspaces;
  await createDb(env.DB)
    .insert(schema.githubInstallation)
    .values({
      id: installationId,
      accountId: installationId,
      accountLogin: `runs-org-${workspaces}`,
      accountType: "Organization",
    });
  await testing.useInstallation(env, workspace.id, installationId);
  return { cookie, installationId, workspaceId: workspace.id, repositoryId: installationId * 10 };
}

type Timing = typeof schema.jobTiming.$inferInsert;

// A finished job: `seconds` long, ending `hoursAgo` hours ago, queued 5s before it started.
function timing(
  installationId: number,
  seconds: number,
  { hoursAgo = 1, ...job }: Partial<Timing> & { hoursAgo?: number } = {},
): Timing {
  ids += 1;
  const completed = Date.now() - hoursAgo * HOUR;
  return {
    id: ids,
    installationId,
    repositoryId: installationId * 10,
    repositoryFullName: "acme/app",
    runId: ids,
    runAttempt: 1,
    workflowName: "CI",
    name: "lint",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    runnerGroupName: "GitHub Actions",
    queuedAt: new Date(completed - seconds * 1000 - 5000),
    startedAt: new Date(completed - seconds * 1000),
    completedAt: new Date(completed),
    ...job,
  };
}

async function insert(rows: Timing[]) {
  const db = createDb(env.DB);
  for (let i = 0; i < rows.length; i += 5)
    await db.insert(schema.jobTiming).values(rows.slice(i, i + 5));
}

function runMessage(
  installationId: number,
  run: Partial<Extract<WebhookMessage, { event: "workflow_run" }>["run"]> & { id: number },
): Extract<WebhookMessage, { event: "workflow_run" }> {
  return {
    event: "workflow_run",
    deliveryId: `d-${run.id}-${run.updatedAt}`,
    action: "completed",
    installationId,
    receivedAt: new Date().toISOString(),
    repository: { id: installationId * 10, fullName: "acme/app" },
    run: {
      runAttempt: 1,
      workflowName: "CI",
      workflowId: null,
      workflowPath: null,
      defaultBranch: null,
      displayTitle: "feat: add the runs page",
      event: "pull_request",
      actorLogin: "zach",
      startedBy: { id: 2, login: "zach" },
      triggeredBy: { id: 2, login: "zach" },
      headBranch: "runs-page",
      headSha: "abc",
      pullRequestNumber: 12,
      headCommitMessage: null,
      status: "completed",
      conclusion: "success",
      htmlUrl: `https://github.com/acme/app/actions/runs/${run.id}`,
      runStartedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
      updatedAt: new Date(Date.now() - HOUR).toISOString(),
      ...run,
    },
  };
}

async function list(cookie: string, query = "") {
  const res = await testing.call(env, `/runs${query}`, cookie);
  if (res.status !== 200) throw new Error(await res.text());
  return (await res.json()) as RunsReport;
}

describe("recordWorkflowRun", () => {
  test("keeps the newest delivery, whatever order they arrive in", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const id = (ids += 1);
    const later = new Date(Date.now() - HOUR).toISOString();
    const earlier = new Date(Date.now() - 2 * HOUR).toISOString();
    await recordWorkflowRun(db, runMessage(installationId, { id, updatedAt: later }));
    // An in_progress delivery that arrives late doesn't rewind the finished run.
    await recordWorkflowRun(
      db,
      runMessage(installationId, {
        id,
        updatedAt: earlier,
        status: "in_progress",
        conclusion: null,
      }),
    );
    const rows = await db.select().from(schema.workflowRun);
    expect(rows.find((row) => row.id === id)).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
    // An unknown installation is skipped.
    expect(await recordWorkflowRun(db, runMessage(1, { id: (ids += 1) }))).toBe(false);
  });

  test("purges runs past retention", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const old = (ids += 1);
    await recordWorkflowRun(
      db,
      runMessage(installationId, {
        id: old,
        updatedAt: new Date(Date.now() - 100 * 24 * HOUR).toISOString(),
      }),
    );
    expect(await purgeOldWorkflowRuns(db)).toBeGreaterThanOrEqual(1);
    const rows = await db.select().from(schema.workflowRun);
    expect(rows.some((row) => row.id === old)).toBe(false);
  });

  test("archives runs before purging them, and keeps them when a send fails", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const old = (ids += 1);
    await recordWorkflowRun(
      db,
      runMessage(installationId, {
        id: old,
        updatedAt: new Date(Date.now() - 100 * 24 * HOUR).toISOString(),
      }),
    );
    const stored = async () =>
      (await db.select().from(schema.workflowRun)).some((row) => row.id === old);

    const down = { send: vi.fn(async () => Promise.reject(new Error("down"))) };
    expect(await purgeOldWorkflowRuns(db, Date.now(), { runs: down })).toBe(0);
    expect(await stored()).toBe(true);

    const runs = { send: vi.fn<(rows: ArchivedRun[]) => Promise<void>>(async () => {}) };
    expect(await purgeOldWorkflowRuns(db, Date.now(), { runs })).toBeGreaterThanOrEqual(1);
    expect(await stored()).toBe(false);
    const row = runs.send.mock.calls.flatMap(([rows]) => rows).find((r) => r.run_id === old);
    expect(row).toMatchObject({ installation_id: installationId, status: "completed" });
    expect(Object.keys(row!)).toEqual(testing.archiveFields("ci_runs"));
  });
});

describe("runs list", () => {
  test.each(["/runs", "/job-times"])(
    "%s overlaps independent reads only on Postgres",
    async (path) => {
      const { cookie, installationId } = await connectedWorkspace();
      await insert([timing(installationId, 60), timing(installationId, 40, { hoursAgo: 360 })]);
      const read = async (backend: "d1" | "postgres", days: number) => {
        const { db, most } = testing.watchOverlap(createDb(env.DB));
        const session = vi.spyOn(env.DB, "withSession").mockReturnValue({
          prepare: (query) => db.$client.prepare(query),
          batch: (statements) => db.$client.batch(statements),
          getBookmark: () => null,
        });
        try {
          const app = { ...env, APP_DATABASE: backend, APP_DB: {} as Hyperdrive };
          const res = await testing.call(app, `${path}?days=${days}`, cookie);
          expect(res.status).toBe(200);
          return { body: await res.json(), overlap: most() };
        } finally {
          session.mockRestore();
        }
      };
      const serial = await read("d1", 14);
      expect(serial.overlap).toBe(1);
      const parallel = await read("postgres", 14);
      expect(parallel.overlap).toBeGreaterThan(1);
      expect(parallel.body).toEqual(serial.body);
      if (path === "/job-times") expect((await read("postgres", 30)).overlap).toBe(1);
      expect((await testing.call(env, path, "")).status).toBe(401);
    },
  );

  test("joins run details to their jobs, times whole runs and works out the usual time", async () => {
    const { cookie, installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const [machine] = await db
      .insert(schema.machine)
      .values({ id: `runs-mac-${installationId}`, workspaceId, name: "Zach's MacBook Pro" })
      .returning();
    const rows: Timing[] = [];
    // Five earlier successful CI runs of 60s each, days ago: they set the usual time.
    for (let i = 0; i < 5; i += 1)
      rows.push(timing(installationId, 60, { runId: 100 + i, hoursAgo: 48 + i }));
    // A routed run: the pick, then lint on the Mac and test on GitHub, which failed.
    rows.push(
      timing(installationId, 3, {
        runId: 200,
        name: "pick",
        labels: ["relayrunner"],
        hoursAgo: 1.1,
      }),
    );
    rows.push(
      timing(installationId, 30, {
        runId: 200,
        labels: ["rr-0123456789ab"],
        runnerGroupName: "Default",
        machineId: machine.id,
      }),
    );
    rows.push(timing(installationId, 90, { runId: 200, name: "test", conclusion: "failure" }));
    await insert(rows);
    await recordWorkflowRun(
      db,
      runMessage(installationId, { id: 200, conclusion: "failure", displayTitle: "fix: picks" }),
    );
    // A run still going: only its workflow_run is known, and no job of it has started yet.
    await recordWorkflowRun(
      db,
      runMessage(installationId, {
        id: 201,
        status: "queued",
        conclusion: null,
        updatedAt: new Date().toISOString(),
      }),
    );
    // Another workspace's run is never listed.
    const other = await connectedWorkspace();
    const theirJob = timing(other.installationId, 10, { runId: 999 });
    await insert([theirJob]);

    const week = await list(cookie);
    expect(week.days).toBe(14);
    expect(week.runs.map((run) => run.runId)).toEqual([201, 200, 100, 101, 102, 103, 104]);
    // One workflow's panel asks for just its runs.
    const ci = await list(cookie, "?repo=acme/app&workflow=CI");
    expect(ci.runs.map((run) => run.runId)).toEqual(expect.arrayContaining([201, 200]));
    expect((await list(cookie, "?repo=acme/app&workflow=Deploy")).runs).toEqual([]);
    const [live, routed] = week.runs;
    expect(live).toMatchObject({ status: "queued", conclusion: null, wallMs: null });
    expect(routed).toMatchObject<Partial<Run>>({
      title: "fix: picks",
      event: "pull_request",
      actor: "zach",
      sha: "abc",
      pullRequest: 12,
      status: "completed",
      conclusion: "failure",
      routed: true,
      usualMs: 65_000,
    });
    expect([...routed.environments].sort()).toEqual(
      [`machine:${machine.id}`, "github:linux-2-core"].sort(),
    );
    expect(week.environments.find((e) => e.key === `machine:${machine.id}`)?.label).toBe(
      "Zach's MacBook Pro",
    );
    // A run with no workflow_run row still shows, from its jobs.
    expect(week.runs[2]).toMatchObject({
      title: null,
      conclusion: "success",
      wallMs: 65_000,
      routed: false,
      url: "https://github.com/acme/app/actions/runs/100/attempts/1",
    });

    // Runs older than the window are left out.
    expect(week.runs.every((run) => run.updatedAt >= Date.now() - 14 * 24 * HOUR)).toBe(true);

    // The run's pick: the machine was busy, so GitHub-hosted took it.
    await db.insert(schema.routeDecision).values({
      workspaceId,
      repositoryId: installationId * 10,
      runId: 200,
      runAttempt: 1,
      step: "github",
      runner: "ubuntu-latest",
      skipped: [{ key: "machine", reason: "machine_full" }],
      notInOrder: [],
      machine: ["self-hosted"],
      github: ["ubuntu-latest"],
      hosted: {},
    });

    const res = await testing.call(env, `/runs/${installationId * 10}/200/1/jobs`, cookie);
    expect(res.status).toBe(200);
    const { run, jobs, walk } = (await res.json()) as {
      run: RunHeader;
      jobs: RunJob[];
      walk: RouteWalk | null;
    };
    expect(walk).toMatchObject({
      step: "github",
      skipped: [{ key: "machine", reason: "machine_full" }],
    });
    expect(run).toMatchObject({
      repository: "acme/app",
      workflow: "CI",
      title: "fix: picks",
      status: "completed",
      conclusion: "failure",
    });
    expect(jobs.map((job) => [job.name, job.conclusion])).toEqual([
      ["test", "failure"],
      ["lint", "success"],
    ]);

    // A job's steps come from GitHub, for the workspace's jobs only.
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      return Response.json({
        steps: [
          {
            number: 1,
            name: "Set up job",
            status: "completed",
            conclusion: "success",
            started_at: "2026-11-12T10:00:00Z",
            completed_at: "2026-11-12T10:00:02Z",
          },
        ],
      });
    });
    const steps = await testing.call(env, `/runs/jobs/${jobs[0]!.id}/steps`, cookie);
    expect(steps.status).toBe(200);
    expect(await steps.json()).toEqual({
      steps: [
        {
          number: 1,
          name: "Set up job",
          status: "completed",
          conclusion: "success",
          startedAt: Date.parse("2026-11-12T10:00:00Z"),
          completedAt: Date.parse("2026-11-12T10:00:02Z"),
        },
      ],
    });
    expect(requested).toEqual([
      `https://api.github.com/repos/acme/app/actions/jobs/${jobs[0]!.id}`,
    ]);
    // The live run's jobs show while they're still going: one running, one waiting for the Mac.
    const now = Date.now();
    await insert([
      timing(installationId, 0, {
        runId: 201,
        name: "build",
        conclusion: null,
        queuedAt: new Date(now - 70_000),
        startedAt: new Date(now - 60_000),
        completedAt: null,
      }),
      timing(installationId, 0, {
        runId: 201,
        name: "e2e",
        labels: ["rr-0123456789ab"],
        machineId: machine.id,
        conclusion: null,
        runnerName: null,
        runnerGroupName: null,
        queuedAt: new Date(now - 30_000),
        startedAt: null,
        completedAt: null,
      }),
    ]);
    // Still going, so the run list doesn't count them, but a started job puts the run in progress
    // (GitHub's in_progress for runs isn't kept).
    expect((await list(cookie)).runs[0]).toMatchObject({
      runId: 201,
      status: "in_progress",
      environments: [],
    });
    const liveRes = await testing.call(env, `/runs/${installationId * 10}/201/1/jobs`, cookie);
    const liveJobs = (await liveRes.json()) as { environments: { key: string }[]; jobs: RunJob[] };
    expect(liveJobs.jobs).toMatchObject([
      { name: "build", status: "in_progress", environment: "github:linux-2-core" },
      { name: "e2e", status: "queued", environment: `machine:${machine.id}`, startedAt: null },
    ]);

    // Everyone watching a running job shares one read of its steps, and a finished job gets its own.
    const kept = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (request: Request) => kept.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => void kept.set(request.url, response),
      },
    });
    const { id: running } = liveJobs.jobs[0]!;
    requested.length = 0;
    const readSteps = () => testing.call(env, `/runs/jobs/${running}/steps`, cookie);
    await readSteps();
    expect((await readSteps()).status).toBe(200);
    expect(requested).toHaveLength(1);
    await db
      .update(schema.jobTiming)
      .set({ completedAt: new Date(), conclusion: "success" })
      .where(sql`${schema.jobTiming.id} = ${running}`);
    await readSteps();
    expect(requested).toHaveLength(2);

    // The other workspace's run isn't reachable by id.
    const theirs = await testing.call(env, `/runs/${other.installationId * 10}/999/1/jobs`, cookie);
    expect(await theirs.json()).toMatchObject({ run: null, jobs: [] });
    expect((await testing.call(env, `/runs/jobs/${theirJob.id}/steps`, cookie)).status).toBe(404);
  });
});

describe("a busy workspace's run list", () => {
  test("reads back to its oldest run only, and all of that run's jobs", async () => {
    const { installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const window = { from: now - 14 * 24 * HOUR, to: now };
    const at = (hoursAgo: number) => new Date(now - hoursAgo * HOUR).toISOString();
    // 300 finished runs, an hour apart, each with one job, in two repos.
    const many = JSON.stringify(Array.from({ length: 300 }, (_, i) => i + 1));
    const first = 80_000_000 + installationId * 1000;
    const ended = sql`${now} - value * ${HOUR}`;
    await db.run(sql`
      insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, workflow_name, name, labels, conclusion, runner_name, runner_group_name,
        queued_at, started_at, completed_at, created_at, updated_at)
      select ${first} + value, ${installationId}, 1 + value % 2, 'acme/' || (value % 2), ${first} + value,
        1, 'CI', 'lint', '["ubuntu-latest"]', 'success', 'runner', 'GitHub Actions',
        ${ended} - 65000, ${ended} - 60000, ${ended}, 0, 0
      from ${numbersIn(many)} as n`);
    await db.run(sql`
      insert into workflow_run (id, run_attempt, installation_id, repository_id, repository_full_name,
        workflow_name, event, actor_login, head_sha, status, conclusion, html_url, run_started_at,
        github_updated_at, created_at, updated_at)
      select ${first} + value, 1, ${installationId}, 1 + value % 2, 'acme/' || (value % 2), 'CI', 'push',
        case when value % 10 = 0 then 'sam' else 'zach' end, 'abc', 'completed', 'success',
        'https://github.com/acme/app', ${ended} - 65000, ${ended}, 0, 0
      from ${numbersIn(many)} as n`);
    // One that began before the oldest run listed (200 hours ago) and is still going: a job finished
    // back then, another just now.
    await insert([
      timing(installationId, 60, { runId: first, name: "build", hoursAgo: 250 }),
      timing(installationId, 60, { runId: first, name: "test", hoursAgo: 0.5 }),
    ]);
    await recordWorkflowRun(
      db,
      runMessage(installationId, {
        id: first,
        status: "queued",
        conclusion: null,
        displayTitle: "slow",
        runStartedAt: at(251),
        updatedAt: at(251),
      }),
    );
    const list = (
      ...args: [only?: { repository: string; workflow: string }, filters?: RunFilters]
    ) => listRuns(db, workspaceId, window, ...args);
    const ids = (report: RunsReport) => report.runs.map((run) => run.runId - first);

    const all = await list();
    expect(all.truncated).toBe(true);
    expect(ids(all)).toEqual(Array.from({ length: 200 }, (_, i) => i));
    expect(all.runs[0]).toMatchObject({
      title: "slow",
      status: "in_progress",
      jobMs: 120_000,
    });
    // Usual times come from the whole window.
    expect(all.runs[1]).toMatchObject({ jobMs: 60_000, usualMs: 65_000 });
    // One workflow's runs, when another repo has a workflow of the same name.
    const one = await list({ repository: "acme/1", workflow: "CI" });
    expect(ids(one)).toEqual(Array.from({ length: 150 }, (_, i) => 2 * i + 1));
    expect(one.truncated).toBe(false);
    // A filter that few runs match reaches as far back as the window.
    expect(ids(await list(undefined, { person: "sam" }))).toEqual(
      Array.from({ length: 30 }, (_, i) => 10 * (i + 1)),
    );
    // A window that ended before the slow run's last job shows it as it was then.
    const past = await listRuns(db, workspaceId, { from: window.from, to: now - 240 * HOUR });
    expect(past.runs.find((run) => run.runId === first)).toMatchObject({ jobMs: 60_000 });

    // A run that was never stored, whose job from before the oldest run listed failed.
    const unstored = first - 1;
    await insert([
      timing(installationId, 60, { runId: unstored, conclusion: "failure", hoursAgo: 260 }),
      timing(installationId, 60, { runId: unstored, name: "deploy", hoursAgo: 0.4 }),
    ]);
    // A run cancelled for a newer one, which is still queued and was last updated before then.
    for (const [id, run] of [
      [first - 2, { conclusion: "cancelled", runStartedAt: at(253), updatedAt: at(0.2) }],
      [
        first - 3,
        { status: "queued", conclusion: null, runStartedAt: at(252), updatedAt: at(252) },
      ],
    ] as const)
      await recordWorkflowRun(
        db,
        runMessage(installationId, { id, headBranch: "superseded", ...run }),
      );
    const byId = new Map((await list()).runs.map((run) => [run.runId, run]));
    expect(byId.get(unstored)).toMatchObject({ conclusion: "failure", jobMs: 120_000 });
    expect(byId.get(first - 2)?.supersededBy).toEqual({ runId: first - 3, runAttempt: 1 });
    expect(byId.has(first - 3)).toBe(false);
  });

  test.skipIf(testing.onPostgres)(
    "looks runs up by key and by branch, whatever the statistics say",
    async () => {
      const { installationId, workspaceId } = await connectedWorkspace();
      const db = createDb(env.DB);
      const now = Date.now();
      // Over 200 runs, all cancelled and longer than the stretch listed, so every lookup runs.
      const first = 90_000_000 + installationId * 1000;
      const many = JSON.stringify(Array.from({ length: 210 }, (_, i) => i + 1));
      await db.run(sql`
      insert into workflow_run (id, run_attempt, installation_id, repository_id, repository_full_name,
        workflow_name, event, head_branch, head_sha, status, conclusion, html_url, run_started_at,
        github_updated_at, created_at, updated_at)
      select ${first} + value, 1, ${installationId}, 1, 'acme/app', 'CI', 'push', 'main', 'abc', 'completed',
        'cancelled', 'https://github.com/acme/app', ${now} - value * 60000 - ${24 * HOUR},
        ${now} - value * 60000, 0, 0
      from ${numbersIn(many)} as n`);
      // An installation with few jobs makes a range of all of them look cheap.
      await env.DB.exec("analyze");
      await env.DB.exec(
        "update sqlite_stat1 set stat = '100000 2 1' where idx = 'job_timing_installation_idx'",
      );
      await env.DB.exec("analyze sqlite_schema");
      const prepare = vi.spyOn(env.DB, "prepare");
      try {
        await listRuns(db, workspaceId, { from: now - 14 * 24 * HOUR, to: now });
        const queries = new Set(prepare.mock.calls.map(([query]) => query));
        const used: string[] = [];
        for (const query of queries) {
          if (!query.includes("as wanted")) continue;
          const plan = await env.DB.prepare(`explain query plan ${query}`)
            .bind(...(query.match(/\?/g) ?? []).map(() => null))
            .all<{ detail: string }>();
          for (const { detail } of plan.results) {
            const [, index] =
              /^SEARCH (?:job_timing|workflow_run) USING INDEX (\S+)/.exec(detail) ?? [];
            if (index) used.push(index);
            expect(detail).not.toMatch(/^SCAN (job_timing|workflow_run)/);
          }
        }
        expect(new Set(used)).toEqual(
          new Set([
            "job_timing_run_idx",
            "sqlite_autoindex_workflow_run_1",
            "workflow_run_branch_idx",
          ]),
        );
      } finally {
        prepare.mockRestore();
        await env.DB.exec("drop table sqlite_stat1").catch(() =>
          env.DB.exec("delete from sqlite_stat1"),
        );
        await env.DB.exec("analyze sqlite_schema");
      }
    },
  );
});

describe("runs that ended early", () => {
  test("names the newer run a cancelled run was superseded by", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
    // Started 3h ago, cancelled 2h ago, a moment after a newer push started run 401.
    await insert([
      timing(installationId, 3600, { runId: 400, conclusion: "cancelled", hoursAgo: 2 }),
      timing(installationId, 60, { runId: 401, hoursAgo: 1.9 }),
      // Cancelled by hand, with nothing newer on its branch until well after.
      timing(installationId, 60, { runId: 402, conclusion: "cancelled", hoursAgo: 1.5 }),
      timing(installationId, 60, { runId: 403, hoursAgo: 0.1 }),
    ]);
    for (const [id, conclusion, startedHoursAgo, branch] of [
      [400, "cancelled", 3, "runs-page"],
      [401, "success", 2.01, "runs-page"],
      [402, "cancelled", 1.6, "other"],
      [403, "success", 0.2, "other"],
    ] as const)
      await recordWorkflowRun(
        db,
        runMessage(installationId, {
          id,
          conclusion,
          headBranch: branch,
          runStartedAt: at(startedHoursAgo),
          updatedAt: at(startedHoursAgo - 0.05),
        }),
      );

    const byId = new Map((await list(cookie)).runs.map((run) => [run.runId, run]));
    expect(byId.get(400)?.supersededBy).toEqual({ runId: 401, runAttempt: 1 });
    expect(byId.get(401)?.supersededBy).toBeNull();
    expect(byId.get(402)?.supersededBy).toBeNull();
  });

  test("reads a run GitHub cancelled as timed out when one of its jobs ran out of time", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    await insert([
      timing(installationId, 900, { runId: 410, name: "e2e", conclusion: "timed_out" }),
      timing(installationId, 60, { runId: 410 }),
    ]);
    await recordWorkflowRun(
      createDb(env.DB),
      runMessage(installationId, { id: 410, conclusion: "cancelled" }),
    );
    const [run] = (await list(cookie)).runs;
    expect(run).toMatchObject({ runId: 410, conclusion: "timed_out", supersededBy: null });
  });
});

describe("workflow times and the job list", () => {
  test("times whole workflow runs from their newest successful runs", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const rows: Timing[] = [];
    // Five CI runs: lint then test, one after the other. Each run is 5s of queue, then 20s + 40s.
    for (let i = 0; i < 5; i++) {
      const runId = (ids += 1);
      rows.push(
        timing(installationId, 20, { runId, hoursAgo: i + 1 + 40_000 / HOUR }),
        timing(installationId, 40, { runId, name: "test", hoursAgo: i + 1 }),
      );
    }
    // A failed run counts as a run, not in the times.
    rows.push(timing(installationId, 5, { conclusion: "failure" }));
    await insert(rows);

    const res = await testing.call(env, "/job-times", cookie);
    const report = (await res.json()) as PerformanceReport;
    const ci = report.workflows.find((row) => row.workflow === "CI");
    // First queued (5s before lint started) to test finishing: 5 + 20 + 40 = 65s. test queued
    // while lint ran, so only lint's 5s queue had no job running.
    expect(ci?.wall).toMatchObject({
      runs: 6,
      successes: 5,
      samples: 5,
      medianMs: 65_000,
      waitMs: 5_000,
    });

    // An agent's answer has the same job times without the whole-run ones.
    const jobsOnly = await testing.call(env, "/job-times?jobsOnly=true", cookie);
    const { workflows } = (await jobsOnly.json()) as JobTimesReport;
    const { repositoryId, repository, workflow, jobs } = ci!;
    expect(workflows).toContainEqual({ repositoryId, repository, workflow, jobs });
    expect((await testing.call(env, "/job-times?jobsOnly=yes", cookie)).status).toBe(400);
  });

  test("reads a busy workspace's runs a day at a time, with the same answer", async () => {
    const { workspaceId, installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const window = { from: now - 14 * 24 * HOUR, to: now };
    // Six CI runs whose lint finishes just before a day of the window ends, and test just after.
    const rows: Timing[] = [];
    for (let day = 1; day <= 6; day++) {
      const runId = (ids += 1);
      rows.push(
        timing(installationId, 20, { runId, hoursAgo: day * 24 + 30_000 / HOUR }),
        timing(installationId, 40, {
          runId,
          name: "test",
          hoursAgo: day * 24 - 10_000 / HOUR,
          labels: ["nscloud-ubuntu-24.04-amd64-4x16"],
          runnerGroupName: "Default",
          conclusion: day === 6 ? "failure" : "success",
        }),
      );
      await recordWorkflowRun(
        db,
        runMessage(installationId, {
          id: runId,
          updatedAt: new Date(now - day * 24 * HOUR + 10_000).toISOString(),
        }),
      );
    }
    await insert(rows);
    const read = async (from: Db = db) => {
      const { workflows } = await performanceReport(from, workspaceId, withPrior(window));
      const { runs } = await listRuns(from, workspaceId, window, {
        repository: "acme/app",
        workflow: "CI",
      });
      return { ci: workflows.find((row) => row.workflow === "CI"), runs };
    };
    const quiet = await read();
    expect(quiet.runs).toHaveLength(6);
    expect(quiet.runs[0]).toMatchObject({ jobMs: 60_000, conclusion: "success" });
    expect(quiet.runs[0]!.environments).toHaveLength(2);
    expect(quiet.ci?.wall).toMatchObject({ runs: 6 });

    // Another workflow's jobs and runs make both tables' windows busy enough to split.
    const many = JSON.stringify(Array.from({ length: DAILY_READ_ROWS }, (_, i) => i));
    const at = sql`${now - HOUR} - (value % 10) * ${24 * HOUR}`;
    await db.run(sql`
      insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, workflow_name, name, labels, conclusion, runner_name, runner_group_name,
        queued_at, started_at, completed_at, created_at, updated_at)
      select 60000000 + value, ${installationId}, 1, 'acme/other', 70000000 + value, 1, 'Fill', 'fill',
        '["ubuntu-latest"]', 'success', 'runner', 'GitHub Actions', ${at} - 65000, ${at} - 60000, ${at}, 0, 0
      from ${numbersIn(many)} as n`);
    await db.run(sql`
      insert into workflow_run (id, run_attempt, installation_id, repository_id,
        repository_full_name, workflow_name, event, head_sha, status, conclusion, html_url, github_updated_at,
        created_at, updated_at)
      select 70000000 + value, 1, ${installationId}, 1, 'acme/other', 'Fill', 'push', 'abc', 'completed', 'success',
        'https://github.com/acme/other', ${at}, 0, 0
      from ${numbersIn(many)} as n`);
    const { db: watched, most } = testing.watchOverlap(db);
    expect(await read(watched)).toEqual(quiet);
    expect(most()).toBe(1);
  });

  test("counts time with no job running as waiting, overlapping jobs once", () => {
    // 0-100: a waits until 10, runs 10-40 beside b (20-50), nothing runs 50-70, c runs 70-90,
    // then 10 more until the run ends.
    expect(waitingMs(0, 100, "10:40,20:50,70:90")).toBe(10 + 20 + 10);
    // A job wholly inside another counts nothing extra; spans past the run are clipped.
    expect(waitingMs(0, 100, "0:80,10:20,90:150")).toBe(10);
    expect(waitingMs(0, 100, null)).toBe(100);
  });

  test("lists finished jobs newest first, picks and other workspaces left out", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const other = await connectedWorkspace();
    const usage = {
      cpuP95: 0.6,
      cpuPeak: 0.9,
      memoryP95Mb: 2048,
      memoryPeakMb: 2300,
      cpus: 4,
      memoryMb: 8192,
      samples: 12,
    };
    await insert([
      timing(other.installationId, 10, { name: "theirs", hoursAgo: 2 }),
      timing(installationId, 10, { name: "older", hoursAgo: 3 }),
      timing(installationId, 10, { name: "newer", hoursAgo: 1, usage, runId: 300 }),
      timing(installationId, 2, { name: "pick", labels: ["relayrunner"] }),
      // Outside a 1-day window.
      timing(installationId, 10, { name: "old", hoursAgo: 30 }),
    ]);
    // The newer job's run is known, so it carries the run's commit, branch, PR and who started it.
    await recordWorkflowRun(createDb(env.DB), runMessage(installationId, { id: 300 }));
    const res = await testing.call(env, "/runs/jobs?days=1", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: HistoryJob[]; truncated: boolean };
    expect(body.jobs.map((job) => job.name)).toEqual(["newer", "older"]);
    expect(body.jobs[0]).toMatchObject({
      repository: "acme/app",
      workflow: "CI",
      environment: "github:linux-2-core",
      sha: "abc",
      actor: "zach",
      branch: "runs-page",
      pullRequest: 12,
      title: "feat: add the runs page",
      usage,
    });
    // A job its machine didn't report on carries no usage at all, nor a commit without its run.
    expect(body.jobs[1]).not.toHaveProperty("usage");
    expect(body.jobs[1]).toMatchObject({ sha: null, actor: null, branch: null, pullRequest: null });
    expect(body.truncated).toBe(false);
  });
});

test("splitEnvs reads each environment", () => {
  const text = `["ubuntu-latest"]\u001fGitHub Actions\u001f\u001e,["rr-1"]\u001fDefault\u001fm1\u001e`;
  expect(splitEnvs(text)).toEqual([
    `["rr-1"]\u001fDefault\u001fm1`,
    `["ubuntu-latest"]\u001fGitHub Actions\u001f`,
  ]);
  expect(splitEnvs(null)).toEqual([]);
});

describe("run failures", () => {
  test("logExcerpt keeps the lines up to the last error, without timestamps", () => {
    const log = [
      "2026-11-14T10:00:00.0000000Z ##[group]Run pnpm test",
      ...Array.from(
        { length: 60 },
        (_, i) => `2026-11-14T10:00:01.0000000Z \u001b[32mline ${i}\u001b[0m`,
      ),
      "2026-11-14T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
      "2026-11-14T10:00:03.0000000Z Post job cleanup.",
      "",
    ].join("\n");
    const excerpt = logExcerpt(log);
    expect(excerpt).toHaveLength(MAX_LINES);
    expect(excerpt.at(-1)).toBe("##[error]Process completed with exit code 1.");
    expect(excerpt.at(-2)).toBe("line 59");
    // A long log is cut to MAX_EXCERPT_CHARS, from the front.
    const long = logExcerpt(Array.from({ length: 50 }, () => "x".repeat(400)).join("\n"));
    expect(long.join("\n").length).toBeLessThanOrEqual(MAX_EXCERPT_CHARS);
  });

  // GitHub for the failure reads: `access` is the user's permission on the repo, `remaining` the
  // installation's calls left of 5,000. Logs answer from `logs`, by job id, else a short failure.
  function stubGitHub({
    access = "read",
    remaining = 4000,
    logs = {},
    annotations = {},
  }: {
    access?: string;
    remaining?: number;
    logs?: Record<number, Response>;
    annotations?: Record<number, string[]>;
  } = {}) {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      if (url.endsWith("/rate_limit"))
        return Response.json({
          resources: { core: { limit: 5000, used: 5000 - remaining, remaining, reset: 2e9 } },
        });
      if (/\/user\/\d+$/.test(url)) return Response.json({ login: "octo" });
      if (url.endsWith("/permission")) return Response.json({ permission: access });
      if (/\/actions\/jobs\/\d+$/.test(url)) return Response.json({ steps: [] });
      const job = Number(url.match(/\/(\d+)\/(annotations|logs)$/)?.[1]);
      if (url.endsWith("/annotations"))
        return Response.json((annotations[job] ?? []).map((message) => ({ message })));
      return (
        logs[job] ?? new Response("2026-11-14T10:00:00Z ok\n2026-11-14T10:00:01Z ##[error]boom\n")
      );
    });
    return requested;
  }

  afterEach(() => forgetRecentFailures());

  test("lists a run's failed jobs with their step, annotations and log excerpt", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const failed = timing(installationId, 30, {
      runId: 300,
      name: "test",
      conclusion: "failure",
      ranSteps: true,
      failedStep: "3. Run tests",
    });
    const lost = timing(installationId, 1, {
      runId: 300,
      name: "e2e",
      conclusion: "failure",
      ranSteps: false,
      // Finished last, so it's listed second.
      hoursAgo: 0.5,
    });
    await insert([timing(installationId, 20, { runId: 300 }), failed, lost]);
    const requested = stubGitHub({
      logs: { [lost.id!]: new Response("gone", { status: 410 }) },
      annotations: {
        [lost.id!]: [
          "The ubuntu-latest label will migrate to Ubuntu 26.04 soon",
          "lost communication",
        ],
      },
    });

    const res = await testing.call(env, `/runs/${installationId * 10}/300/1/failures`, cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      more: 0,
      jobs: [
        {
          id: failed.id,
          name: "test",
          conclusion: "failure",
          runner: "ubuntu-latest",
          runnerFailed: false,
          failedStep: "3. Run tests",
          annotations: [],
          log: ["ok", "##[error]boom"],
          cause: null,
          noRunner: null,
        },
        {
          id: lost.id,
          name: "e2e",
          conclusion: "failure",
          runner: "ubuntu-latest",
          runnerFailed: true,
          failedStep: null,
          annotations: ["lost communication"],
          log: null,
          cause: null,
          noRunner: null,
        },
      ],
    });
    // The access check (2) and a rate check, then annotations and log per job.
    expect(requested).toHaveLength(7);
  });

  test("explains a job GitHub found no runner for, and how often that happens to others", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const onMac = (installation: number, waitedMin: number, row: Partial<Timing> = {}) => {
      const completedAt = new Date(Date.now() - 60 * 60_000);
      return timing(installation, 30, {
        runId: 400,
        labels: ["macos-15"],
        conclusion: "cancelled",
        runnerName: null,
        startedAt: null,
        queuedAt: new Date(completedAt.getTime() - waitedMin * 60_000),
        completedAt,
        ...row,
      });
    };
    const gaveUp = onMac(installationId, 15, { name: "build" });
    const cancelled = onMac(installationId, 15, { name: "e2e" });
    const soon = onMac(installationId, 2, { name: "lint" });
    // Five other accounts with ten jobs each. GitHub gave up on four for three of them; the other two
    // cancelled a job of their own after an hour, which says nothing about GitHub.
    const others = Array.from({ length: 5 }, (_, account) =>
      Array.from({ length: 10 }, (_, n) =>
        n < (account < 3 ? 4 : 1)
          ? onMac(installationId * 1000 + account, account < 3 ? 15 : 60)
          : timing(installationId * 1000 + account, 30, { labels: ["macos-15"], hoursAgo: 1 }),
      ),
    ).flat();
    await createDb(env.DB)
      .insert(schema.githubInstallation)
      .values(
        Array.from({ length: 5 }, (_, account) => ({
          id: installationId * 1000 + account,
          accountId: installationId * 1000 + account,
          accountLogin: `mac-org-${account}`,
          accountType: "Organization" as const,
        })),
      );
    await insert([gaveUp, cancelled, soon, ...others]);
    const requested = stubGitHub({
      annotations: {
        [gaveUp.id!]: [
          "The job was not acquired by Runner of type hosted even after multiple attempts",
          "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
        ],
        // A person cancelled this one: the notice alone doesn't say GitHub gave up.
        [cancelled.id!]: ["Due to capacity constraints, jobs may experience longer queue times."],
      },
    });

    const res = await testing.call(env, `/runs/${installationId * 10}/400/1/failures`, cookie);
    const { jobs, more } = (await res.json()) as RunFailures;
    expect(more).toBe(0);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: gaveUp.id, failedStep: null, log: [], cause: null });
    const { elsewherePercent, ...noRunner } = jobs[0]!.noRunner!;
    expect(noRunner).toEqual({ waitedMs: 15 * 60_000, capacity: true, platform: "macOS" });
    // 12 of 48.
    expect(elsewherePercent).toBe(25);
    expect(requested.some((url) => url.endsWith("/logs"))).toBe(false);

    const one = (id: number) => testing.call(env, `/runs/jobs/${id}/failure`, cookie);
    expect((await one(gaveUp.id!)).status).toBe(200);
    expect((await one(cancelled.id!)).status).toBe(404);
    expect((await one(soon.id!)).status).toBe(404);
    const other = onMac(installationId, 15, { labels: ["depot-macos-latest"] });
    await insert([other]);
    const before = requested.length;
    expect((await one(other.id!)).status).toBe(404);
    // A known-cancelled job isn't asked about again, and only GitHub's own runners are asked about.
    expect((await one(cancelled.id!)).status).toBe(404);
    expect(requested).toHaveLength(before);

    const detail = await testing.call(env, `/jobs/${gaveUp.id}`, cookie);
    expect(await detail.json()).toMatchObject({ failure: { noRunner: { capacity: true } } });
    const plain = await testing.call(env, `/jobs/${cancelled.id}`, cookie);
    expect(await plain.json()).toMatchObject({ failure: null });
  });

  test("reads one failed job's excerpt once, then reuses it", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const failed = timing(installationId, 30, { conclusion: "failure", failedStep: "2. Test" });
    const passed = timing(installationId, 30);
    await insert([failed, passed]);
    const requested = stubGitHub();

    const res = await testing.call(env, `/runs/jobs/${failed.id}/failure`, cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ failedStep: "2. Test", log: ["ok", "##[error]boom"] });
    const reads = requested.length;
    expect((await testing.call(env, `/runs/jobs/${failed.id}/failure`, cookie)).status).toBe(200);
    expect(requested).toHaveLength(reads);
    // A job that passed has no failure to show.
    expect((await testing.call(env, `/runs/jobs/${passed.id}/failure`, cookie)).status).toBe(404);
  });

  test("shows a failure only to someone who can read the repo on GitHub", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const failed = timing(installationId, 30, { conclusion: "failure" });
    await insert([failed]);
    const requested = stubGitHub({ access: "none" });

    const res = await testing.call(env, `/runs/jobs/${failed.id}/failure`, cookie);
    expect(res.status).toBe(403);
    expect(requested.some((url) => url.endsWith("/logs"))).toBe(false);
  });

  test("leaves the installation's last API calls to routing", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const failed = timing(installationId, 30, { conclusion: "failure" });
    await insert([failed]);
    const requested = stubGitHub({ remaining: 300 });

    const res = await testing.call(env, `/runs/jobs/${failed.id}/failure`, cookie);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "GITHUB_RATE_LIMITED" } });
    expect(requested.some((url) => url.endsWith("/logs"))).toBe(false);
  });
});

describe("live jobs", () => {
  test("lists the workspace's running and queued jobs, picks and finished jobs left out", async () => {
    const { cookie, installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const [machine] = await db
      .insert(schema.machine)
      .values({ id: `live-mac-${installationId}`, workspaceId, name: "studio" })
      .returning();
    const now = Date.now();
    const going = { conclusion: null, completedAt: null } as const;
    const rows = [
      // Running on the machine, started 2 minutes ago.
      timing(installationId, 0, {
        ...going,
        name: "build",
        labels: ["rr-0123456789ab"],
        machineId: machine.id,
        queuedAt: new Date(now - 3 * 60_000),
        startedAt: new Date(now - 2 * 60_000),
      }),
      // Running on GitHub, started 5 minutes ago: listed first.
      timing(installationId, 0, {
        ...going,
        name: "test",
        queuedAt: new Date(now - 6 * 60_000),
        startedAt: new Date(now - 5 * 60_000),
      }),
      // Waiting for a self-hosted runner.
      timing(installationId, 0, {
        ...going,
        name: "gpu",
        labels: ["self-hosted", "gpu"],
        runnerName: null,
        runnerGroupName: null,
        queuedAt: new Date(now - 60_000),
        startedAt: null,
      }),
      // A pick still going, a finished job and a job GitHub never finished two days ago.
      timing(installationId, 0, { ...going, name: "pick", labels: ["relayrunner"] }),
      timing(installationId, 30, { name: "done" }),
      // Five finished runs of test on GitHub, for its typical time.
      ...[300, 310, 320, 330, 340].map((seconds) =>
        timing(installationId, seconds, { name: "test" }),
      ),
      timing(installationId, 0, {
        ...going,
        name: "ghost",
        queuedAt: new Date(now - 48 * HOUR),
        startedAt: null,
      }),
    ];
    await insert(rows);
    const other = await connectedWorkspace();
    await insert([timing(other.installationId, 0, { ...going, name: "theirs" })]);

    const res = await testing.call(env, "/runs/live", cookie);
    expect(res.status).toBe(200);
    const live = (await res.json()) as LiveJobs;
    expect(live.running.map((job) => job.name)).toEqual(["test", "build"]);
    expect(live.queued).toMatchObject([
      { name: "gpu", labels: ["self-hosted", "gpu"], environment: "self-hosted:default" },
    ]);
    expect(live.running[1]).toMatchObject({ environment: `machine:${machine.id}` });
    expect(live.running[0]?.typical).toEqual({ medianMs: 320_000, p90Ms: 336_000, samples: 5 });
    // No finished runs of build on that machine.
    expect(live.running[1]?.typical).toBeNull();
    expect(live.environments.find((env) => env.key === `machine:${machine.id}`)?.label).toBe(
      "studio",
    );
  });
});

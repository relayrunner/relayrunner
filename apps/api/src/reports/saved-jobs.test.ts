import { BREAKDOWN_BY, type RunFilters } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import { resaveReportDay, saveNextReportDays } from "../ingest/job-report-days.ts";
import { oldestRollupDay } from "../ingest/job-rollup-dirty.ts";
import { forgetReportCache } from "../report-cache.ts";
import * as testing from "../testing.ts";
import { DAY_MS } from "../time.ts";
import { breakdown } from "./breakdown.ts";
import { d1Source } from "./job-source.ts";
import { LOOKUP_RUNS, matchingRuns } from "./matching-runs.ts";
import { lastDays, withPrior } from "./report-window.ts";
import { performanceReport } from "./runs.ts";
import { savedJobs } from "./saved-jobs.ts";

const NOW = Date.now();
const TODAY = NOW - (NOW % DAY_MS);
const window = withPrior(lastDays(5));

let db: Db;
let installationId: number;
let workspaceId: string;

const RUNNERS = [
  { labels: ["ubuntu-latest"], runnerGroupName: "GitHub Actions" },
  { labels: ["rr-aaaaaaaaaaaa"], machineId: "machine-1" },
  { labels: ["rr-bbbbbbbbbbbb"], machineId: "machine-1" },
  { labels: ["blacksmith-2vcpu-ubuntu-2404"] },
];
const STARTERS = [
  { startedByLogin: "ada", headBranch: "main", event: "push" },
  { actorLogin: "renovate[bot]", headBranch: "renovate/x", event: "pull_request" },
  { startedByLogin: "grace", headBranch: "claude/fix", event: "pull_request" },
];

beforeAll(async () => {
  const env = await testing.createTestEnv();
  db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Saved jobs", "saved-jobs");
  ({ id: workspaceId, installationId } = workspace);
  const inserts = [];
  for (let i = 0; i < 300; i += 1) {
    const run = Math.floor(i / 3);
    const end = NOW - 60_000 - i * 50 * 60_000;
    const repo = {
      installationId,
      repositoryId: 20 + (run % 2),
      repositoryFullName: `acme/repo-${run % 2}`,
    };
    inserts.push(
      db.insert(schema.jobTiming).values({
        ...repo,
        id: 70_000 + i,
        runId: 80_000 + run,
        runAttempt: 1,
        workflowName: run % 4 ? "CI" : "Deploy",
        name: ["build", "test (a)", "test (b)"][i % 3]!,
        conclusion: ["success", "success", "failure", "timed_out", "cancelled"][i % 5],
        runnerName: "runner",
        queuedAt: i % 7 ? new Date(end - 15 * 60_000) : null,
        // Some clocks say a job finished before it started.
        startedAt: new Date(end - (i % 31 ? (i % 11) * 60_000 : -4_000)),
        completedAt: new Date(end),
        ranSteps: i % 4 !== 0,
        ...RUNNERS[i % RUNNERS.length]!,
        // Never picked up, and a pick.
        ...(i % 17 === 0 && { runnerName: null, startedAt: null, conclusion: "cancelled" }),
        ...(i % 19 === 0 && { labels: ["relayrunner"], machineId: null }),
      }),
    );
    // One in eight runs was never stored.
    if (i % 3 === 0 && run % 8)
      inserts.push(
        db.insert(schema.workflowRun).values({
          ...repo,
          id: 80_000 + run,
          runAttempt: 1,
          workflowName: run % 4 ? "CI" : "Deploy",
          headSha: "abc",
          status: "completed",
          conclusion: "success",
          runStartedAt: new Date(end - 20 * 60_000),
          githubUpdatedAt: new Date(end),
          ...STARTERS[run % STARTERS.length]!,
        }),
      );
  }
  await db.batch(inserts as [(typeof inserts)[0]]);
});

const FILTERS: RunFilters[] = [
  { workflow: "CI" },
  { person: "ada" },
  { person: "bots", workflow: "CI" },
  { branch: "claude/fix" },
  { trigger: "pull_request" },
  { agent: "none" },
  { agent: "claude", trigger: "push" },
];

async function answers() {
  forgetReportCache();
  const found: Record<string, unknown> = {};
  for (const filters of FILTERS) {
    const name = JSON.stringify(filters);
    found[name] = await performanceReport(db, workspaceId, window, filters);
    for (const by of BREAKDOWN_BY)
      found[`${by} ${name}`] = await breakdown(db, workspaceId, window, { by, filters });
  }
  for (const by of BREAKDOWN_BY)
    for (const repo of [undefined, "acme/repo-1"])
      found[`${by} ${repo}`] = await breakdown(db, workspaceId, window, {
        by,
        repo,
        perDay: true,
        utcOffset: 330,
      });
  return testing.ordered(found) as Record<string, unknown>;
}

const jobsOf = (of: "person" | "trigger") =>
  breakdown(db, workspaceId, window, { by: of }).then(({ total }) => total.jobs);

test("reports on every job answer the same from saved days and from job_timing", async () => {
  const live = await answers();
  // A gradual report's days are saved a few at a time, however many are left.
  for (let times = 0; times < 4; times += 1)
    await saveNextReportDays(db, installationId, oldestRollupDay(NOW), TODAY);
  const saved = await db.select().from(schema.jobReportDay);
  expect(saved.filter(({ report, rows }) => report === "jobs" && rows).length).toBeGreaterThan(8);
  expect(await answers()).toEqual(live);

  // Only the saved days have these now. The window's first day is only partly in it, so it isn't one.
  const before = await jobsOf("person");
  await db.$client
    .prepare(
      "delete from job_timing where installation_id = ? and completed_at >= ? and completed_at < ?",
    )
    .bind(installationId, TODAY - 4 * DAY_MS, TODAY)
    .run();
  expect(await jobsOf("person")).toBe(before);
});

test("a run's row is read as it is now", async () => {
  const person = { by: "person", filters: { person: "lin" } } as const;
  expect((await breakdown(db, workspaceId, window, person)).total.jobs).toBe(0);
  await db.update(schema.workflowRun).set({ startedByLogin: "lin" });
  expect((await breakdown(db, workspaceId, window, person)).total.jobs).toBeGreaterThan(50);
});

// Production's statistics say workflow_run is small, and D1 then read all of it for a long list.
test.skipIf(testing.onPostgres)(
  "runs are looked up by key, whatever D1's statistics say",
  async () => {
    await db.run(sql`analyze`);
    await db.run(sql`update sqlite_stat1 set stat = '836 1 1' where tbl = 'workflow_run'`);
    await db.run(sql`analyze sqlite_schema`);
    const plans: string[] = [];
    const source = d1Source(db, workspaceId);
    await matchingRuns(
      {
        ...source,
        all: async (query) => {
          const steps = await db.all<{ detail: string }>(sql`explain query plan ${query}`);
          plans.push(...steps.map((step) => step.detail));
          return source.all(query);
        },
      },
      { branch: "main" },
      () => Array.from({ length: LOOKUP_RUNS }, (_, i) => i + 1),
    );
    expect(plans.join("\n")).toMatch(/SEARCH workflow_run USING .*\(id=\?\)/);
    expect(plans.join("\n")).not.toContain("SCAN workflow_run");
  },
);

test("another installation's run isn't used", async () => {
  const person = { by: "person", filters: { person: "lin" } } as const;
  const owner = (id: number) => db.update(schema.workflowRun).set({ installationId: id });
  await db.insert(schema.githubInstallation).values({
    id: installationId + 1,
    accountId: 77,
    accountLogin: "someone-else",
    accountType: "Organization",
  });
  await owner(installationId + 1);
  expect((await breakdown(db, workspaceId, window, person)).total.jobs).toBe(0);
  await owner(installationId);
});

test("a day whose jobs changed is saved again", async () => {
  const day = TODAY - 2 * DAY_MS;
  const before = await jobsOf("trigger");
  await resaveReportDay(db, installationId, day, TODAY);
  expect(await jobsOf("trigger")).toBeLessThan(before);
});

const SAVED = Date.UTC(2026, 10, 3);
const MINUTE = 60_000;

test("a day keeps each job a runner ran or none took, with its run and kind written once", async () => {
  const env = await testing.createTestEnv();
  const db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Saved jobs", "saved-jobs");
  const { installationId } = workspace;
  const repo = { repositoryId: 7, repositoryFullName: "acme/app", workflowName: "CI" };
  const onMachine = { name: "test", machineId: "machine-1", runnerGroupName: null };
  const jobs: Partial<typeof schema.jobTiming.$inferInsert>[] = [
    {},
    // The same kind of job in another run.
    { runId: 2, conclusion: "failure", ranSteps: false, queuedAt: null },
    // Two jobs on a machine, each with a label of its own.
    { ...onMachine, labels: ["rr-aaaaaaaaaaaa"] },
    { ...onMachine, labels: ["rr-bbbbbbbbbbbb"], runAttempt: 2, conclusion: "timed_out" },
    // One no runner took, a pick, a skipped one and the day after's.
    { runnerName: null, startedAt: null, conclusion: "cancelled" },
    { labels: ["relayrunner"] },
    { conclusion: "skipped" },
    { completedAt: new Date(SAVED + 24 * 60 * MINUTE) },
  ];
  for (const [i, job] of jobs.entries())
    await db.insert(schema.jobTiming).values({
      id: 100 + i,
      installationId,
      ...repo,
      runId: 1,
      runAttempt: 1,
      name: "build",
      labels: ["ubuntu-latest"],
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      conclusion: "success",
      ranSteps: true,
      queuedAt: new Date(SAVED + i * MINUTE),
      startedAt: new Date(SAVED + (i + 1) * MINUTE),
      completedAt: new Date(SAVED + (i + 21) * MINUTE),
      ...job,
    });

  const kind = {
    repositoryId: 7,
    repository: "acme/app",
    workflow: "CI",
    name: "build",
    labels: '["ubuntu-latest"]',
    runnerGroupName: "GitHub Actions",
    machineId: null,
  };
  expect(
    await savedJobs.read(db, installationId, { from: SAVED, to: SAVED + 24 * 60 * MINUTE }),
  ).toEqual({
    runs: [
      [1, 1],
      [1, 2],
      [2, 1],
    ],
    kinds: [kind, { ...kind, ...onMachine, labels: '["rr-000000000000"]' }],
    run: [0, 0, 1, 0, 2],
    kind: [0, 1, 1, 0, 0],
    completedAt: [21, 23, 24, 25, 22].map((minutes) => SAVED + minutes * MINUTE),
    runMs: [20, 20, 20, 0, 20].map((minutes) => minutes * MINUTE),
    waitMs: [MINUTE, MINUTE, MINUTE, null, null],
    // Ran and passed, ran and failed, never picked up, ran and its runner failed.
    is: [1 + 2, 1 + 2, 1 + 4, 16, 1 + 4 + 8],
  });
});

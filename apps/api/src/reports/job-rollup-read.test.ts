import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { refillDetailRuns, runJobRollup } from "../ingest/job-rollup.ts";
import { usageReport } from "../ingest/job-timings.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { breakdown, type BreakdownOptions } from "./breakdown.ts";
import { providerMinutes, providerReport, providersOverview } from "./provider-report.ts";
import { providerTrends } from "./provider-trends.ts";
import { type Window, withPrior } from "./report-window.ts";

const RUNNERS: [string[], string][] = [
  [["blacksmith-4vcpu-ubuntu-2404"], "Default"],
  [["ubuntu-latest"], "GitHub Actions"],
  [["depot-ubuntu-24.04-4"], "Default"],
];
const PRIVATE = 77_001;
const PUBLIC = 77_002;

let env: Env;
let db: Db;
let workspaceId: string;
let installationId: number;
let ids = 970_000;

const now = Date.now();
const today = utcDay(now);
// Neither end is on the hour, so the hours at each end are cut.
const window = withPrior({ from: today - 6 * DAY_MS + 5.4 * HOUR_MS, to: now - 0.3 * HOUR_MS });
const bars = { bucketMs: DAY_MS, origin: utcDay(window.from) };

function job(completed: number, values: Partial<typeof schema.jobTiming.$inferInsert> = {}) {
  ids += 1;
  const [labels, runnerGroupName] = RUNNERS[ids % RUNNERS.length]!;
  // Quarter minutes, which add up the same in any order.
  const startedAt = completed - (ids % 27) * 15_000;
  return {
    id: ids,
    installationId,
    repositoryId: ids % 2 ? PRIVATE : PUBLIC,
    repositoryFullName: ids % 2 ? "acme/app" : "acme/oss",
    runId: Math.floor(ids / 3),
    runAttempt: 1,
    workflowName: ids % 5 ? "CI" : "Deploy",
    name: `job ${ids % 4}`,
    labels,
    conclusion: ids % 7 ? "success" : "failure",
    runnerName: "runner",
    runnerGroupName,
    queuedAt: new Date(startedAt - ((ids * 13) % 90) * 1000),
    startedAt: new Date(startedAt),
    completedAt: new Date(completed),
    ...values,
  } satisfies typeof schema.jobTiming.$inferInsert;
}

const cut = (options: Partial<BreakdownOptions> & Pick<BreakdownOptions, "by">) =>
  breakdown(db, workspaceId, window, { limit: 100, now, ...options });

// Every answer the rollups give, to compare before and after they're built.
const answers = async () => ({
  usage: await usageReport(db, workspaceId, window),
  overview: await providersOverview(db, workspaceId, window, bars, now),
  minutes: await providerMinutes(db, installationId, window, bars),
  blacksmith: await providerReport(db, workspaceId, "blacksmith", window, now),
  trends: await providerTrends(db, workspaceId, "blacksmith", window, bars),
  provider: await cut({ by: "provider", perDay: true }),
  // A zone whose midnight falls between two UTC days, which only the hours can tell apart.
  runner: await cut({ by: "runner", perDay: true, utcOffset: -300 }),
  os: await cut({ by: "os" }),
  inRepo: await cut({ by: "provider", repo: "acme/app" }),
  job: await cut({ by: "job", perDay: true }),
  jobType: await cut({ by: "job_type" }),
  repository: await cut({ by: "repository", perDay: true }),
  workflow: await cut({ by: "workflow" }),
  inWorkflow: await cut({ by: "job", perDay: true, filters: { workflow: "CI" } }),
  // The hours don't know a job's workflow.
  workflowRunners: await cut({ by: "runner", filters: { workflow: "Deploy" }, repo: "acme/app" }),
  workflowRuns: await cut({ by: "workflow", filters: { workflow: "Deploy" } }),
});

async function rollUp() {
  while (await runJobRollup(db, installationId, now));
}

beforeAll(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Rollups", "rollups");
  ({ id: workspaceId, installationId } = workspace);
  for (const [id, fullName] of [
    [PRIVATE, "acme/app"],
    [PUBLIC, "acme/oss"],
  ] as const)
    await db.insert(schema.githubRepository).values({
      id,
      installationId,
      fullName,
      private: id === PRIVATE,
      githubStateAt: new Date(),
    });
  const rows = [
    // Either side of each end of the window.
    job(window.from - 1),
    job(window.from),
    job(window.to - 1),
    job(window.to),
    // One that no runner took.
    job(today - 2 * DAY_MS, { runnerName: null, conclusion: "cancelled" }),
  ];
  for (let at = window.prior.from; at < now; at += 1.7 * HOUR_MS) rows.push(job(Math.floor(at)));
  for (let i = 0; i < rows.length; i += 5)
    await db.insert(schema.jobTiming).values(rows.slice(i, i + 5));
});

describe("reports on the job rollups", () => {
  test("answer the same before the rollups are built, after, and without the raw jobs", async () => {
    const [counted] = await db.all<{ jobs: number }>(sql`
      select count(*) as jobs from job_timing where installation_id = ${installationId}
        and runner_name is not null
        and completed_at >= ${window.from} and completed_at < ${window.to}`);
    const unbuilt = await answers();
    expect(unbuilt.provider.total.jobs).toBe(counted!.jobs);
    expect(unbuilt.job.total.jobs).toBe(counted!.jobs);
    expect(unbuilt.overview.providers.reduce((sum, p) => sum + p.jobs, 0)).toBe(counted!.jobs);

    // Days in a zone between two hours are always counted from the raw jobs.
    const oneWorkflow = { filters: { workflow: "CI" }, perDay: true } as const;
    const zone = { ...oneWorkflow, utcOffset: 330 };
    expect((await cut({ by: "job", ...zone })).total).toEqual(unbuilt.inWorkflow.total);

    await rollUp();
    expect(await answers()).toEqual(unbuilt);

    // Whole days the rollups hold, clear of both windows' ends.
    const gone = await db.all(sql`
      delete from job_timing where installation_id = ${installationId}
        and completed_at >= ${today - 4 * DAY_MS} and completed_at < ${today - 2 * DAY_MS}
      returning *`);
    expect(gone.length).toBeGreaterThan(20);
    expect(await answers()).toEqual(unbuilt);
    // A cut the rollups can't make goes through every job: those of the saved days, or the raw ones.
    expect((await cut({ by: "trigger" })).total.jobs).toBe(unbuilt.provider.total.jobs);
    await db.delete(schema.jobReportDay);
    const raw = await cut({ by: "trigger" });
    expect(raw.total.jobs).toBe(unbuilt.provider.total.jobs - gone.length);
  });

  test("reads a dirty day from the raw jobs until it's built again", async () => {
    const before = await cut({ by: "provider" });
    const jobsBefore = (await cut({ by: "job" })).total.jobs;
    const day = today - 2 * DAY_MS;
    await db.insert(schema.jobTiming).values(job(day + 3 * HOUR_MS));
    expect((await cut({ by: "provider" })).total.jobs).toBe(before.total.jobs);
    await db.run(sql`update job_rollup_state set dirty_days = ${JSON.stringify([day])}
      where installation_id = ${installationId}`);
    expect((await cut({ by: "provider" })).total.jobs).toBe(before.total.jobs + 1);
    expect((await cut({ by: "job" })).total.jobs).toBe(jobsBefore + 1);
    await rollUp();
    expect((await cut({ by: "provider" })).total.jobs).toBe(before.total.jobs + 1);
  });

  test("days in a zone between two hours are read from the raw jobs", async () => {
    // The raw jobs of two settled days are gone, so only the rollups count them.
    const rolled = await cut({ by: "provider", perDay: true, utcOffset: 60 });
    const raw = await cut({ by: "provider", perDay: true, utcOffset: 330 });
    expect(raw.total.jobs).toBeLessThan(rolled.total.jobs);
  });

  test("a day's least busy jobs count in the total and the rest, without a name", async () => {
    const named = await cut({ by: "job" });
    const day = today - 3 * DAY_MS;
    // One job on one runner: two would land on the same row without their names.
    const [folded] = await db.all<{
      repo: number;
      workflow: string;
      job: string;
      runner: string;
      jobs: number;
    }>(sql`
      select repository_id as repo, workflow, job, runner, sum(jobs) as jobs from job_detail_day
      where installation_id = ${installationId} and day = ${day}
      group by 1, 2, 3, 4 order by 1, 2, 3, 4 limit 1`);
    const { repo, workflow, job: name, runner, jobs } = folded!;
    await db.run(sql`
      update job_detail_day set repository_id = 0, repository = '', workflow = '', job = ''
      where installation_id = ${installationId} and day = ${day} and repository_id = ${repo}
        and workflow = ${workflow} and job = ${name} and runner = ${runner}`);
    const capped = await cut({ by: "job" });
    expect(capped.total).toEqual(named.total);
    expect(capped.rest).toMatchObject({ jobs, rows: 1 });
    const types = await cut({ by: "job_type" });
    expect(types.total.jobs).toBe(named.total.jobs);
    // One workflow's could be among them, so they're counted from the raw jobs.
    const [raw] = await db.all<{ jobs: number }>(sql`
      select count(*) as jobs from job_timing where installation_id = ${installationId}
        and runner_name is not null and workflow_name = 'CI'
        and completed_at >= ${window.from} and completed_at < ${window.to}`);
    const one = await cut({ by: "job", filters: { workflow: "CI" } });
    expect(one.total.jobs).toBe(raw!.jobs);
  });
});

test("providers and rows with as many jobs come back by name", async () => {
  const at = today - 5 * DAY_MS;
  const tied = { startedAt: new Date(at - 60_000), queuedAt: new Date(at - 60_000) };
  const from = at - 1;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Ties", "ties");
  // Read by their labels, `nscloud` before `ubuntu`, which isn't the order of the providers' names.
  for (const label of [
    "nscloud-ubuntu-24.04-amd64-4x16",
    "ubuntu-latest",
    "blacksmith-4vcpu-ubuntu-2404",
  ])
    await db.insert(schema.jobTiming).values(
      job(at, {
        ...tied,
        labels: [label],
        runnerGroupName: "Default",
        installationId: workspace.installationId,
      }),
    );
  const span = withPrior({ from, to: at + HOUR_MS });
  const names = ["blacksmith", "github", "namespace"];
  const overview = await providersOverview(db, workspace.id, span, null, now);
  expect(overview.providers.map((p) => p.provider)).toEqual(names);
  const { rows } = await breakdown(db, workspace.id, span, { by: "provider", limit: 2, now });
  expect(rows.map((row) => row.key)).toEqual(names.slice(0, 2));
});

describe("runs", () => {
  const midnight = today - 2 * DAY_MS;
  const byRepo = async (options: Partial<BreakdownOptions> = {}, span: Window = window) =>
    breakdown(db, workspaceId, span, { by: "repository", limit: 100, now, ...options });
  const runsOf = async (repository: string, span?: Window) =>
    (await byRepo({}, span)).rows.find((row) => row.key === repository)?.runs;
  const night = { runId: 1, repositoryId: 77_003, repositoryFullName: "acme/night" };

  async function rebuild(days: number[]) {
    for (const day of days) {
      await db.run(sql`update job_rollup_state set dirty_days = ${JSON.stringify([day])}
        where installation_id = ${installationId}`);
      await rollUp();
    }
  }

  beforeAll(async () => {
    await db.insert(schema.jobTiming).values([
      job(midnight - 60_000, night),
      // Another job of the run, on another runner, and a re-run of it the day after.
      job(midnight + 60_000, { ...night, name: "late" }),
      job(midnight + 90_000, { ...night, name: "again", runAttempt: 2 }),
    ]);
    await rebuild([midnight - DAY_MS, midnight]);
  });

  test("count once across midnight and a re-run, on the day the first job finished", async () => {
    const stored = await db.all<{ day: number; runs: number }>(sql`
      select day, sum(runs) as runs from job_detail_day
      where repository = 'acme/night' group by day order by day`);
    expect(stored).toEqual([
      { day: midnight - DAY_MS, runs: 1 },
      { day: midnight, runs: 0 },
    ]);
    const { rows, days } = await byRepo({ perDay: true });
    const row = rows.find(({ key }) => key === "acme/night")!;
    expect(row).toMatchObject({ runs: 1, jobs: 3 });
    const first = days!.indexOf(new Date(midnight - DAY_MS).toISOString().slice(0, 10));
    expect(row.perDay!.runs!.slice(first, first + 2)).toEqual([1, 0]);
    expect(row.perDay!.jobs.slice(first, first + 2)).toEqual([1, 2]);
  });

  test("count in the window they start in, or when it starts mid-day, in what's left of the run", async () => {
    expect(await runsOf("acme/night", { from: midnight - DAY_MS, to: midnight })).toBe(1);
    expect(await runsOf("acme/night", { from: midnight, to: today })).toBe(0);
    expect(await runsOf("acme/night", { from: midnight + 70_000, to: today })).toBe(1);
  });

  test("come from the raw jobs for a day that isn't filled, and from the rollup once it is", async () => {
    const day = midnight - DAY_MS;
    const filled = await byRepo();
    await db.run(sql`update job_detail_day set runs = null
      where installation_id = ${installationId} and day < ${today}`);
    await db.run(sql`update job_rollup_state set detail_runs_from = null
      where installation_id = ${installationId}`);
    // The unfilled days' raw jobs that an earlier test deleted can't be counted again.
    const [held] = await db.all<{ jobs: number }>(sql`select count(*) as jobs from job_timing
      where installation_id = ${installationId} and completed_at >= ${day}
        and completed_at < ${midnight}`);
    expect(held!.jobs).toBeGreaterThan(0);
    expect(await runsOf("acme/night")).toBe(1);

    const unfilledDays = async () =>
      (
        await db.all<{ day: number }>(sql`select distinct day from job_detail_day
          where installation_id = ${installationId} and runs is null order by day`)
      ).map((row) => row.day);
    const before = await unfilledDays();
    // Newest first, and detail_built_through stays.
    const through = () =>
      db.all<{ at: number }>(sql`select detail_built_through as at from job_rollup_state
        where installation_id = ${installationId}`);
    const built = await through();
    // Yesterday isn't built yet in the first hours of a day.
    await refillDetailRuns(db, installationId, now, (built[0]!.at - midnight) / DAY_MS);
    expect(await unfilledDays()).toEqual(before.filter((d) => d < midnight));
    // Half filled: the run's first day comes from the raw jobs and its second from the rollup.
    const half = await byRepo({ perDay: true });
    const nightRow = half.rows.find((row) => row.key === "acme/night")!;
    expect(nightRow).toMatchObject({ runs: 1, jobs: 3 });
    const first = half.days!.indexOf(new Date(day).toISOString().slice(0, 10));
    expect(nightRow.perDay!.runs!.slice(first, first + 2)).toEqual([1, 0]);
    await refillDetailRuns(db, installationId, now, 100);
    expect(await unfilledDays()).toEqual([]);
    expect(await through()).toEqual(built);
    expect(await runsOf("acme/night")).toBe(1);
    expect(filled.rows.find((row) => row.key === "acme/night")?.runs).toBe(1);
  });
});

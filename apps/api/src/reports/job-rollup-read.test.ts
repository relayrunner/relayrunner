import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { runJobRollup } from "../ingest/job-rollup.ts";
import { usageReport } from "../ingest/job-timings.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { breakdown, type BreakdownOptions } from "./breakdown.ts";
import { providerReport, providersOverview } from "./provider-report.ts";
import { providerTrends } from "./provider-trends.ts";
import { withPrior } from "./report-window.ts";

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
  blacksmith: await providerReport(db, workspaceId, "blacksmith", window, now),
  trends: await providerTrends(db, workspaceId, "blacksmith", window, bars),
  provider: await cut({ by: "provider", perDay: true }),
  // A zone whose midnight falls between two UTC days, which only the hours can tell apart.
  runner: await cut({ by: "runner", perDay: true, utcOffset: -300 }),
  os: await cut({ by: "os" }),
  inRepo: await cut({ by: "provider", repo: "acme/app" }),
  job: await cut({ by: "job", perDay: true }),
  jobType: await cut({ by: "job_type" }),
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

    await rollUp();
    expect(await answers()).toEqual(unbuilt);

    // Whole days the rollups hold, clear of both windows' ends.
    const gone = await db.all(sql`
      delete from job_timing where installation_id = ${installationId}
        and completed_at >= ${today - 4 * DAY_MS} and completed_at < ${today - 2 * DAY_MS}
      returning *`);
    expect(gone.length).toBeGreaterThan(20);
    expect(await answers()).toEqual(unbuilt);
    // A cut the rollups can't make reads the raw jobs.
    const raw = await cut({ by: "provider", filters: { workflow: "CI" } });
    expect(raw.total.jobs).toBeLessThan(unbuilt.provider.total.jobs - gone.length);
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

test("a run whose jobs finish on two days counts once, on the first", async () => {
  const midnight = today - DAY_MS;
  const run = { runId: 1, repositoryId: PRIVATE, repositoryFullName: "acme/night" };
  await db
    .insert(schema.jobTiming)
    .values([job(midnight - 60_000, run), job(midnight + 60_000, run)]);
  const { rows, days } = await cut({ by: "repository", perDay: true });
  const night = rows.find((row) => row.key === "acme/night");
  expect(night).toMatchObject({ runs: 1, jobs: 2 });
  const first = days!.indexOf(new Date(midnight - DAY_MS).toISOString().slice(0, 10));
  expect(night!.perDay!.runs!.slice(first, first + 2)).toEqual([1, 0]);
  expect(night!.perDay!.jobs.slice(first, first + 2)).toEqual([1, 1]);
});

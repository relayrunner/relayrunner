import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { ensureWorkspace, findInstallationAndWorkspace } from "../github/installations.ts";
import { environmentFor } from "../reports/environments.ts";
import { jobRoutingPick } from "../reports/job-sql.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import * as testing from "../testing.ts";
import { histogramBucket } from "./job-histogram.ts";
import {
  capRows,
  DETAIL,
  JOB_DETAIL_DAYS,
  jobDetailRows,
  purgeJobDetail,
  rebuildJobDetail,
} from "./job-detail.ts";
import {
  applyMark,
  markJobDirty,
  markJobsDirty,
  markRecentDaysDirty,
  oldestRollupDay,
} from "./job-rollup-dirty.ts";
import {
  compactJobRollup,
  enqueueJobRollups,
  JOB_ROLLUP_HOURLY_DAYS,
  jobRollupTask,
  rebuildJobRollup,
  refillDetailRuns,
  runJobRollup,
} from "./job-rollup.ts";
import { selectRows } from "./job-rollup-rows.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import { recordJobTiming } from "./job-timings.ts";

let env: Env;
let ids = 990_000;
let repos = 9_900;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `rollup-${crypto.randomUUID().slice(0, 8)}`;
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

interface Job {
  runId: number;
  labels: string[];
  completedAt: number;
  minutes?: number;
  conclusion?: string;
  waitMs?: number;
  // No runner ever took it.
  unstarted?: boolean;
  // The machine that ran it.
  machineId?: string;
  name?: string;
}

async function finish(db: Db, installationId: number, repo: number, job: Job) {
  ids += 1;
  const startedAt = job.completedAt - (job.minutes ?? 2) * 60_000;
  await recordJobTiming(
    db,
    {
      event: "workflow_job",
      deliveryId: `rollup-${ids}`,
      action: "completed",
      installationId,
      receivedAt: new Date().toISOString(),
      repository: { id: repo, fullName: "acme/app" },
      job: {
        id: ids,
        runId: job.runId,
        runAttempt: 1,
        name: job.name ?? "test",
        workflowName: "CI",
        status: "completed",
        conclusion: job.conclusion ?? "success",
        labels: job.labels,
        headBranch: "main",
        headSha: "abc",
        runnerName: job.unstarted ? null : "runner",
        runnerGroupName: job.unstarted ? null : "Default",
        createdAt: new Date(startedAt - (job.waitMs ?? 5_000)).toISOString(),
        startedAt: job.unstarted ? null : new Date(startedAt).toISOString(),
        completedAt: new Date(job.completedAt).toISOString(),
      },
    },
    await findInstallationAndWorkspace(db, installationId),
  );
  if (job.machineId)
    await db.run(sql`update job_timing set machine_id = ${job.machineId}
      where id = ${ids}`);
  return ids;
}

function pick(workspaceId: string, repo: number, runId: number, step: string, runner: string) {
  return {
    workspaceId,
    repositoryId: repo,
    runId,
    runAttempt: 1,
    pickJobId: `pick-${runId}`,
    step,
    runner,
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
  } satisfies typeof schema.routeDecision.$inferInsert;
}

const hours = (db: Db, installationId: number) =>
  db.query.jobRollupHour.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
    orderBy: (t, { asc }) => [asc(t.hour), asc(t.step), asc(t.ran), asc(t.runner)],
  });

const details = (db: Db, installationId: number) =>
  db.query.jobDetailDay.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
    orderBy: (t, { asc }) => [asc(t.day), asc(t.routed), asc(t.job)],
  });

const stateOf = (db: Db, installationId: number) =>
  db.query.jobRollupState.findFirst({ where: (t, { eq }) => eq(t.installationId, installationId) });

describe("job rollup", () => {
  test("sums jobs per hour, runner, route step and whether they ran", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 5 * HOUR_MS;
    await db.insert(schema.routeDecision).values([pick(ws.id, repo, 1, "github", "ubuntu-latest")]);
    const at = hour + 10 * 60_000;
    for (const job of [
      // The pick: never in the rollup.
      { runId: 1, labels: ["relayrunner"], completedAt: at },
      // Routed.
      { runId: 1, labels: ["ubuntu-latest"], minutes: 3, completedAt: at, waitMs: 30_000 },
      { runId: 1, labels: ["ubuntu-latest"], minutes: 1, completedAt: at, conclusion: "failure" },
      // Observed: no pick in its run.
      { runId: 2, labels: ["ubuntu-latest"], minutes: 2, completedAt: at },
      // Cancelled before a runner took it.
      {
        runId: 2,
        labels: ["ubuntu-latest"],
        completedAt: at,
        conclusion: "cancelled",
        unstarted: true,
      },
    ])
      await finish(db, ws.installationId, repo, job);

    await rebuildJobRollup(db, ws.installationId, hour, hour + HOUR_MS);
    const rows = await hours(db, ws.installationId);
    const runner = {
      hour: new Date(hour),
      runner: environmentFor(["ubuntu-latest"], "Default", null).key,
      labels: '["ubuntu-latest"]',
      public: 0,
    };
    expect(rows).toMatchObject([
      { ...runner, step: "", ran: 0, jobs: 1, cancelled: 1, runMs: 0, okRunHist: {}, waitHist: {} },
      {
        ...runner,
        step: "",
        ran: 1,
        jobs: 1,
        succeeded: 1,
        runMs: 120_000,
        roundedMinutes: 2,
        okRunHist: { [histogramBucket(120_000)]: 1 },
      },
      {
        ...runner,
        step: "github",
        ran: 1,
        jobs: 2,
        succeeded: 1,
        failed: 1,
        roundedMinutes: 4,
        waitedJobs: 2,
        waitMs: 35_000,
        okRunHist: { [histogramBucket(180_000)]: 1 },
        otherRunHist: { [histogramBucket(60_000)]: 1 },
        waitHist: { [histogramBucket(30_000)]: 1, [histogramBucket(5_000)]: 1 },
      },
    ]);

    // Nothing new writes nothing; a job gone deletes its row.
    expect(await rebuildJobRollup(db, ws.installationId, hour, hour + HOUR_MS)).toBe(0);
    await db.run(sql`delete from job_timing where installation_id = ${ws.installationId}
      and run_id = 2`);
    await rebuildJobRollup(db, ws.installationId, hour, hour + HOUR_MS);
    expect((await hours(db, ws.installationId)).map((row) => row.step)).toEqual(["github"]);
  });

  test("sums jobs on the same runner into one row, whatever their labels", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 5 * HOUR_MS;
    const at = hour + 10 * 60_000;
    // A machine route gives each job labels of its own.
    for (const label of ["rr-a1", "rr-b2", "rr-c3"])
      await finish(db, ws.installationId, repo, {
        runId: 1,
        labels: ["self-hosted", label],
        completedAt: at,
        machineId: "m1",
      });

    await rebuildJobRollup(db, ws.installationId, hour, hour + HOUR_MS);
    expect(await hours(db, ws.installationId)).toMatchObject([
      { runner: "machine:m1", labels: '["self-hosted","rr-a1"]', jobs: 3, succeeded: 3 },
    ]);
  });

  test("sums the jobs that ran per day, repo, workflow, job and whether a pick routed them", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const day = utcDay(Date.now()) - DAY_MS;
    const at = day + 10 * HOUR_MS;
    await db.insert(schema.routeDecision).values([pick(ws.id, repo, 1, "github", "ubuntu-latest")]);
    for (const job of [
      // The pick: never in the rollup.
      { runId: 1, labels: ["relayrunner"], completedAt: at },
      // Matrix legs of one routed job.
      {
        runId: 1,
        name: "test (ubuntu, 20)",
        labels: ["ubuntu-latest"],
        minutes: 3,
        completedAt: at,
      },
      {
        runId: 1,
        name: "test (ubuntu, 22)",
        labels: ["ubuntu-latest"],
        minutes: 2,
        completedAt: at,
      },
      // The same job, observed.
      {
        runId: 2,
        name: "test (ubuntu, 20)",
        labels: ["ubuntu-latest"],
        minutes: 1,
        completedAt: at,
      },
      // No runner took it.
      { runId: 2, name: "lint", labels: ["ubuntu-latest"], completedAt: at, unstarted: true },
    ])
      await finish(db, ws.installationId, repo, job);

    await rebuildJobDetail(db, ws.installationId, day);
    const row = {
      day: new Date(day),
      repositoryId: repo,
      repository: "acme/app",
      workflow: "CI",
      job: "test",
      runner: environmentFor(["ubuntu-latest"], "Default", null).key,
      labels: '["ubuntu-latest"]',
    };
    expect(await details(db, ws.installationId)).toMatchObject([
      { ...row, routed: 0, jobs: 1, roundedMinutes: 1 },
      { ...row, routed: 1, jobs: 2, succeeded: 2, roundedMinutes: 5, runMs: 300_000 },
    ]);
    expect(await rebuildJobDetail(db, ws.installationId, day)).toBe(0);
  });

  test("sums a day's least busy rows past the cap into one row per runner", () => {
    const row = (job: string, runner: string, roundedMinutes: number) =>
      ({
        installationId: 1,
        at: 0,
        repositoryId: 7,
        workflow: "CI",
        job,
        runner,
        provider: "",
        usageType: 0,
        routed: 0,
        repository: "acme/app",
        public: 0,
        labels: "[]",
        runnerGroupName: "",
        jobs: 1,
        roundedMinutes,
      }) as Parameters<typeof capRows>[0][number];
    const capped = capRows(
      [row("a", "x", 1), row("b", "x", 9), row("c", "y", 2), row("d", "x", 3), row("e", "y", 1)],
      2,
    );
    expect(
      capped.map(({ job, runner, jobs, roundedMinutes }) => [job, runner, jobs, roundedMinutes]),
    ).toEqual([
      ["b", "x", 1, 9],
      ["d", "x", 1, 3],
      ["", "y", 2, 3],
      ["", "x", 1, 1],
    ]);
  });

  test("deletes days of job_detail_day past its range", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const row = {
      installationId: ws.installationId,
      repositoryId: 1,
      workflow: "CI",
      job: "test",
      runner: "github:ubuntu-latest",
      provider: "",
      usageType: 0,
      routed: 0,
      repository: "acme/app",
      public: 0,
      labels: "[]",
      runnerGroupName: "",
    };
    const kept = utcDay(now) - JOB_DETAIL_DAYS * DAY_MS;
    await db.insert(schema.jobDetailDay).values({ ...row, day: new Date(kept - DAY_MS) });
    await db.insert(schema.jobDetailDay).values({ ...row, day: new Date(kept) });
    await purgeJobDetail(db, ws.installationId, now);
    expect((await details(db, ws.installationId)).map((r) => r.day.getTime())).toEqual([kept]);
  });

  test.skipIf(testing.onPostgres)(
    "reads one installation's jobs by its index and each job's pick by key",
    async () => {
      const db = createDb(env.DB);
      const t = schema.jobTiming;
      const plan = await db.all<{ detail: string }>(sql`explain query plan
      select count(*) from ${t} left join route_decision as rd on rd.id = ${jobRoutingPick}
      where ${t.installationId} = 1 and ${t.completedAt} >= 0 and ${t.completedAt} < 1`);
      const details = plan.map((row) => row.detail);
      expect(details[0]).toMatch(/job_timing USING INDEX job_timing_installation_idx/);
      expect(details.some((d) => /rd USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
    },
  );

  test("reads a busy day a few hours at a time, and counts a run that spans them once", async () => {
    const db = createDb(env.DB);
    const { installationId } = await workspace();
    const day = utcDay(Date.now()) - 2 * DAY_MS;
    const [runs, jobsPerRun] = [1_000, 6];
    // Each run's jobs finish three hours apart.
    await db.run(sql`with recursive job(n) as (
        select cast(0 as bigint) union all select n + 1 from job where n < ${runs * jobsPerRun - 1})
      insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, workflow_name, name, labels, conclusion, runner_name, started_at, completed_at,
        created_at, updated_at)
      select 5000000 + n, ${installationId}, 7001, 'acme/app',
        700000 + cast(n / ${jobsPerRun} as integer), 1, 'CI', 'test', '["ubuntu-latest"]', 'success', 'runner',
        ${day} + n % ${jobsPerRun} * ${3 * HOUR_MS} + n,
        ${day} + n % ${jobsPerRun} * ${3 * HOUR_MS} + n + 60000, 0, 0
      from job`);
    const all = vi.spyOn(db, "all");

    const rows = await jobDetailRows(db, installationId, day, day + DAY_MS);

    expect(rows).toMatchObject([{ at: day, jobs: runs * jobsPerRun, runs }]);
    // One query counts each hour's jobs, and the rest read them.
    expect(all.mock.calls.length).toBeGreaterThan(2);
  });

  test("refuses to build a day job_timing no longer holds whole", async () => {
    const db = createDb(env.DB);
    const before = oldestRollupDay(Date.now()) - DAY_MS;
    await expect(rebuildJobRollup(db, 1, before, before + DAY_MS)).rejects.toThrow();
  });

  test("backfills a day per run, then builds hours, and builds marked days again", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const now = Date.now();
    const today = utcDay(now);
    const twoDaysAgo = today - 2 * DAY_MS;
    await finish(db, ws.installationId, repo, {
      runId: 1,
      labels: ["ubuntu-latest"],
      completedAt: twoDaysAgo + HOUR_MS,
    });

    // A new installation starts at the oldest day job_timing holds whole, and has more to build.
    expect(await runJobRollup(db, ws.installationId, now)).toBe(true);
    expect((await stateOf(db, ws.installationId))?.builtThrough.getTime()).toBe(
      oldestRollupDay(now) + DAY_MS,
    );
    // Pretend it caught up to two days ago.
    await db
      .update(schema.jobRollupState)
      .set({ builtThrough: new Date(twoDaysAgo), detailBuiltThrough: new Date(twoDaysAgo) })
      .where(sql`installation_id = ${ws.installationId}`);
    await runJobRollup(db, ws.installationId, now);
    expect((await stateOf(db, ws.installationId))?.builtThrough.getTime()).toBe(
      twoDaysAgo + DAY_MS,
    );
    expect((await hours(db, ws.installationId)).map((row) => row.jobs)).toEqual([1]);

    // A late job on a built day marks it; so does a receipt on a job there.
    const late = await finish(db, ws.installationId, repo, {
      runId: 2,
      labels: ["ubuntu-latest"],
      completedAt: twoDaysAgo + 2 * HOUR_MS,
    });
    expect((await stateOf(db, ws.installationId))?.dirtyDays).toEqual([twoDaysAgo]);
    await markJobDirty(db, late);
    expect((await stateOf(db, ws.installationId))?.dirtyDays).toEqual([twoDaysAgo]);

    // The next run builds yesterday's hours, the detail of the day before, which the hours now
    // pass, and the marked day.
    await runJobRollup(db, ws.installationId, now);
    const state = await stateOf(db, ws.installationId);
    expect(state?.builtThrough.getTime()).toBe(today);
    expect(state?.detailBuiltThrough?.getTime()).toBe(today - DAY_MS);
    expect(state?.dirtyDays).toEqual([]);
    expect((await hours(db, ws.installationId)).map((row) => row.jobs)).toEqual([1, 1]);
    expect((await details(db, ws.installationId)).map((row) => row.jobs)).toEqual([2]);

    // At today, it builds the hours up to the current one, and is caught up.
    expect(await runJobRollup(db, ws.installationId, now)).toBe(false);
    expect((await stateOf(db, ws.installationId))?.builtThrough.getTime()).toBe(
      Math.floor(now / HOUR_MS) * HOUR_MS,
    );

    // The daily safety net marks the last three days.
    await markRecentDaysDirty(db, now);
    expect((await stateOf(db, ws.installationId))?.dirtyDays).toEqual([
      today - 3 * DAY_MS,
      today - 2 * DAY_MS,
      today - DAY_MS,
    ]);
  });

  test("the first run after midnight finishes yesterday, and later runs build today", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const today = utcDay(Date.now());
    // Yesterday's last run left built_through at 23:00.
    await db.insert(schema.jobRollupState).values({
      installationId: ws.installationId,
      builtThrough: new Date(today - HOUR_MS),
      detailBuiltThrough: new Date(today - DAY_MS),
    });
    // One finished in yesterday's last hours, one in its last hour, and one this morning.
    for (const completedAt of [today - 3.5 * HOUR_MS, today - HOUR_MS / 2, today + 5.5 * HOUR_MS])
      await finish(db, ws.installationId, repo, {
        runId: 1,
        labels: ["ubuntu-latest"],
        completedAt,
      });

    await runJobRollup(db, ws.installationId, today + HOUR_MS / 4);
    expect((await stateOf(db, ws.installationId))?.builtThrough.getTime()).toBe(today);
    expect((await hours(db, ws.installationId)).map((row) => row.jobs)).toEqual([1, 1]);

    await runJobRollup(db, ws.installationId, today + 6.25 * HOUR_MS);
    expect((await stateOf(db, ws.installationId))?.builtThrough.getTime()).toBe(
      today + 6 * HOUR_MS,
    );
    expect((await hours(db, ws.installationId)).map((row) => row.jobs)).toEqual([1, 1, 1]);
  });

  test("a backfilling run queues the next about a minute later, and a caught-up one doesn't", async () => {
    const ws = await workspace();
    const sent: [unknown, unknown][] = [];
    const queued = {
      ...env,
      INSTALLATION_TASKS: {
        send: async (body: unknown, options: unknown) => sent.push([body, options]),
      },
    } as unknown as Env;
    const random = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.999);
    await jobRollupTask(queued, ws.installationId);
    await jobRollupTask(queued, ws.installationId);
    random.mockRestore();
    // Spread out, so tasks that ran together once don't keep running together.
    const next = { kind: "job-rollup", installationId: ws.installationId };
    expect(sent).toEqual([
      [next, { delaySeconds: 30 }],
      [next, { delaySeconds: 90 }],
    ]);
    const db = createDb(env.DB);
    await db
      .update(schema.jobRollupState)
      .set({
        builtThrough: new Date(utcDay(Date.now())),
        detailBuiltThrough: new Date(utcDay(Date.now())),
      })
      .where(sql`installation_id = ${ws.installationId}`);
    sent.length = 0;
    await jobRollupTask(queued, ws.installationId);
    expect(sent).toEqual([]);
  });

  test("moves days past the hourly window to job_rollup_day", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const old = utcDay(now) - (JOB_ROLLUP_HOURLY_DAYS + 2) * DAY_MS;
    const row = {
      installationId: ws.installationId,
      labels: '["ubuntu-latest"]',
      runner: "github:ubuntu-latest",
      runnerGroupName: "",
      provider: "github",
      usageType: 3,
      public: 0,
      step: "",
      ran: 1,
    };
    await db.insert(schema.jobRollupHour).values([
      { ...row, hour: new Date(old + HOUR_MS), jobs: 3, runMs: 1_000, okRunHist: { 5: 2, 9: 1 } },
      { ...row, hour: new Date(old + 5 * HOUR_MS), jobs: 2, runMs: 500, okRunHist: { 9: 2 } },
    ]);
    expect(await compactJobRollup(db, ws.installationId, now)).toBe(old);
    const days = await db.query.jobRollupDay.findMany({
      where: (t, { eq }) => eq(t.installationId, ws.installationId),
    });
    expect(days).toMatchObject([
      { ...row, day: new Date(old), jobs: 5, runMs: 1_500, okRunHist: { 5: 2, 9: 3 } },
    ]);
    expect(await hours(db, ws.installationId)).toEqual([]);
    expect(await compactJobRollup(db, ws.installationId, now)).toBeNull();
  });

  test("an uninstall keeps everything the rollup holds in job_rollup_day, by GitHub account", async () => {
    const db = createDb(env.DB);
    const installationId = 9_123;
    const account = 91_230;
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: account,
      accountLogin: "rollup-uninstall",
      accountType: "Organization",
    });
    await ensureWorkspace(db, installationId);
    const now = Date.now();
    const today = utcDay(now);
    const job = async (completedAt: number, costMicros: number) => {
      ids += 1;
      await db.insert(schema.jobTiming).values({
        id: ids,
        installationId,
        repositoryId: 1,
        repositoryFullName: "acme/api",
        runId: ids,
        runAttempt: 1,
        name: "test",
        labels: ["ubuntu-latest"],
        conclusion: "success",
        runnerName: "runner",
        startedAt: new Date(completedAt - 60_000),
        completedAt: new Date(completedAt),
        usageType: 1,
        provider: "mock",
        costMicros,
      });
      return ids;
    };
    const built = await job(today - 3 * DAY_MS + HOUR_MS, 1_000);
    await job(today - DAY_MS + HOUR_MS, 2_000);
    // Built from job_timing up to two days ago.
    await db
      .insert(schema.jobRollupState)
      .values({ installationId, builtThrough: new Date(today - 3 * DAY_MS) });
    await runJobRollup(db, installationId, now);
    // Then a receipt changes the built job's cost, and marks its day.
    await db.run(sql`update job_timing set cost_micros = 1500 where id = ${built}`);
    await markJobDirty(db, built);
    // And a day job_timing no longer holds, only in the hours.
    const old = today - 80 * DAY_MS;
    await db.insert(schema.jobRollupHour).values({
      installationId,
      hour: new Date(old + HOUR_MS),
      labels: '["ubuntu-latest"]',
      runner: "github:ubuntu-latest",
      runnerGroupName: "",
      provider: "mock",
      usageType: 1,
      public: 0,
      step: "",
      ran: 1,
      jobs: 4,
      costMicros: 900,
      okRunHist: { 40: 4 },
    });

    await forgetInstallation(
      { ...env, ROUTER: { getByName: () => ({ purge: async () => {} }) } } as unknown as Env,
      db,
      installationId,
    );
    expect(await hours(db, installationId)).toEqual([]);
    expect(await stateOf(db, installationId)).toBeUndefined();
    const days = await db.query.jobRollupDay.findMany({
      where: (t, { eq }) => eq(t.githubAccountId, account),
      orderBy: (t, { asc }) => [asc(t.day)],
    });
    expect(days).toMatchObject([
      { installationId, day: new Date(old), jobs: 4, costMicros: 900, okRunHist: { 40: 4 } },
      { day: new Date(today - 3 * DAY_MS), jobs: 1, costMicros: 1_500, costedJobs: 1 },
      {
        day: new Date(today - DAY_MS),
        jobs: 1,
        costMicros: 2_000,
        okRunHist: { [histogramBucket(60_000)]: 1 },
      },
    ]);
  });

  test("runs as before while a deploy is ahead of the migration that adds the tables", async () => {
    const early = await testing.createTestEnv();
    const db = createDb(early.DB);
    for (const table of ["job_rollup_hour", "job_rollup_day", "job_rollup_state"])
      await db.run(sql.raw(`drop table ${table}`));
    const ws = (
      await testing.createWorkspace(early, (await testing.signIn(early)).cookie, "early", "early")
    ).workspace;
    // A late job, a receipt, a runner's past jobs and the cron.
    const late = await finish(db, ws.installationId, (repos += 1), {
      runId: 1,
      labels: ["ubuntu-latest"],
      completedAt: Date.now() - 2 * DAY_MS,
    });
    await applyMark(markJobDirty(db, late));
    await applyMark(markJobsDirty(db, ws.installationId, sql`true`));
    await applyMark(markRecentDaysDirty(db));
    expect(await enqueueJobRollups(early)).toBe(0);
    // An uninstall still deletes the installation.
    await db.insert(schema.githubInstallation).values({
      id: 9_124,
      accountId: 91_240,
      accountLogin: "rollup-early",
      accountType: "Organization",
    });
    await forgetInstallation(early, db, 9_124);
    expect(
      await db.query.githubInstallation.findFirst({ where: (t, { eq }) => eq(t.id, 9_124) }),
    ).toBeUndefined();
  });

  test("the hourly run asks an installation without its older runs to refill them, and only then", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const sent: unknown[] = [];
    const queued = {
      ...env,
      INSTALLATION_TASKS: {
        sendBatch: async (messages: { body: unknown }[]) =>
          sent.push(...messages.map(({ body }) => body)),
      },
    } as unknown as Env;
    const task = () =>
      sent
        .splice(0)
        .filter(
          (body) => (body as { installationId: number }).installationId === ws.installationId,
        );
    // Built before runs were counted, and caught up.
    const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
    await db.insert(schema.jobRollupState).values({
      installationId: ws.installationId,
      builtThrough: new Date(hour),
      detailBuiltThrough: new Date(utcDay(now)),
    });
    await enqueueJobRollups(queued, now);
    expect(task()).toEqual([
      { kind: "job-rollup", installationId: ws.installationId, refillRuns: true },
    ]);
    const from = async () => (await stateOf(db, ws.installationId))?.detailRunsFrom?.getTime();
    await refillDetailRuns(db, ws.installationId, now);
    expect(await from()).toBe(utcDay(now) - 5 * DAY_MS);
    await refillDetailRuns(db, ws.installationId, now, 100);
    expect(await from()).toBe(oldestRollupDay(now));
    await enqueueJobRollups(queued, now);
    expect(task()).toEqual([]);

    // A new installation's days are built with their runs.
    const fresh = await workspace();
    await runJobRollup(db, fresh.installationId, now);
    expect((await stateOf(db, fresh.installationId))?.detailRunsFrom?.getTime()).toBe(
      oldestRollupDay(now),
    );
  });

  test("reads job_detail_day before the migration that adds its runs", async () => {
    const early = await testing.createTestEnv();
    await early.DB.prepare("alter table job_detail_day drop column runs").run();
    const db = createDb(early.DB);
    await db.insert(schema.githubInstallation).values({
      id: 9_125,
      accountId: 91_250,
      accountLogin: "rollup-no-runs",
      accountType: "Organization",
    });
    const day = utcDay(Date.now()) - DAY_MS;
    await early.DB.prepare(
      `insert into job_detail_day (installation_id, day, repository_id, workflow, job, runner,
        provider, usage_type, routed, repository, public, labels, runner_group_name, jobs)
        values (9125, ?, 1, 'CI', 'test', 'github:ubuntu-latest', '', 0, 0, 'acme/app', 0, '[]', '', 3)`,
    )
      .bind(day)
      .run();
    expect(await selectRows(db, DETAIL, 9_125, day, day + DAY_MS)).toMatchObject([
      { at: day, jobs: 3, runs: null },
    ]);
  });
});

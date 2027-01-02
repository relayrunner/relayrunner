import type { OverviewReport } from "@relayrunner/api-types";
import { BASE_BOOK, listRate } from "@relayrunner/providers";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import { cycleStart } from "../providers/minutes/actions-billing.ts";
import * as prices from "../providers/prices/prices.ts";
import type { Env } from "../env.ts";
import { histogramOf, histogramPercentile } from "../ingest/job-histogram.ts";
import { markDirtyTimes } from "../ingest/job-rollup-dirty.ts";
import { runJobRollup } from "../ingest/job-rollup.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";

let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), FLAGS_ALL_ON: "on" };
});

let jobIds = 990_000;
const COMPLETED = Date.now() - 3_600_000;

// The median the report gives one job time: the middle of its histogram bucket.
const median = (ms: number) => Math.round(histogramPercentile(histogramOf([ms]), 0.5)!);

type Timing = typeof schema.jobTiming.$inferInsert;

// A two-minute job ending an hour ago, on GitHub's ubuntu-latest at a stored cost of $0.012.
function timing(installationId: number, job: Partial<Timing> = {}): Timing {
  jobIds += 1;
  return {
    id: jobIds,
    installationId,
    repositoryId: 811,
    repositoryFullName: "acme/app",
    runId: jobIds,
    runAttempt: 1,
    workflowName: "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    queuedAt: new Date(COMPLETED - 130_000),
    startedAt: new Date(COMPLETED - 120_000),
    completedAt: new Date(COMPLETED),
    usageType: 3,
    provider: "github",
    costMicros: 12_000,
    costBasis: 1,
    ...job,
  };
}

async function setUp(slug: string, installationId: number, repositoryId = 811) {
  const { cookie: signedIn } = await testing.signIn(env);
  const { workspace, cookie } = await testing.createWorkspace(env, signedIn, slug, slug);
  const db = createDb(env.DB);
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: installationId,
    accountLogin: slug,
    accountType: "Organization",
  });
  await testing.useInstallation(env, workspace.id, installationId);
  await db.insert(schema.githubRepository).values({
    id: repositoryId,
    installationId,
    fullName: "acme/app",
    private: true,
    githubStateAt: new Date(),
  });
  return { db, cookie };
}

describe("overview", () => {
  test.each([false, true])(
    "keeps macOS prices and allowances by size across rollups (split hours %s)",
    async (split) => {
      const installationId = split ? 98761 : 98762;
      const { db, cookie } = await setUp("mac-" + installationId, installationId, installationId);
      const now = Date.now();
      const day = utcDay(now) - 5 * DAY_MS;
      const path = `/overview?from=${day}&to=${day + 2 * DAY_MS}&origin=${day}`;
      expect((await testing.call(env, path, "")).status).toBe(401);
      await db
        .insert(schema.actionsBilling)
        .values({ installationId, plan: "free", checkedAt: new Date(now) });
      await db.insert(schema.githubRepository).values({
        installationId,
        id: installationId + 10,
        fullName: "acme/public",
        private: false,
        githubStateAt: new Date(now),
      });
      const job = (isPublic: boolean, large: boolean) => {
        const end = day + (split && large ? 3 : 2) * HOUR_MS;
        return timing(installationId, {
          repositoryId: isPublic ? installationId + 10 : installationId,
          repositoryFullName: isPublic ? "acme/public" : "acme/app",
          labels: [large ? "macos-latest-xlarge" : "macos-latest"],
          queuedAt: new Date(end - 610000),
          startedAt: new Date(end - 600000),
          completedAt: new Date(end),
          ...(isPublic
            ? { costMicros: null, costBasis: null, provider: null, usageType: null }
            : { costMicros: large ? 1020000 : 620000 }),
        });
      };
      const check = async (pairs: number) => {
        const response = await testing.call(env, path, cookie);
        expect(response.status).toBe(200);
        const { totals, jobs } = (await response.json()) as OverviewReport;
        expect(totals).toMatchObject({
          jobs: 2 * pairs,
          cost: 1.02 * pairs,
          includedCost: 0.62,
          githubCost: 1.02 * pairs,
        });
        expect(jobs.map((j) => j.cost)).toEqual(pairs === 1 ? [1.64] : [1.64, 1.02]);
      };
      await db.insert(schema.jobTiming).values([job(false, false), job(false, true)]);
      await check(1);
      await db.insert(schema.jobTiming).values([job(true, false), job(true, true)]);
      await check(2);
      await db
        .insert(schema.jobRollupState)
        .values({ installationId, builtThrough: new Date(day), detailBuiltThrough: new Date(day) });
      while (await runJobRollup(db, installationId, now)) {}
      await check(2);
      // Simulate a pre-deploy build with only the old shared key. A dirty-day rebuild
      // must restore the missing size and replace the stale measures at both grains.
      for (const table of [schema.jobRollupHour, schema.jobDetailDay]) {
        await db
          .delete(table)
          .where(sql`installation_id = ${installationId} and runner = 'github:macos-xl'`);
        await db
          .update(table)
          .set({ jobs: 2, runMs: 1200000, roundedMinutes: 20 })
          .where(sql`installation_id = ${installationId}`);
      }
      await markDirtyTimes(db, installationId, [day], now);
      await runJobRollup(db, installationId, now);
      await check(2);
      await db.insert(schema.jobTiming).values(job(true, false));
      await markDirtyTimes(db, installationId, [day], now);
      await runJobRollup(db, installationId, now);
      const late = (await (await testing.call(env, path, cookie)).json()) as OverviewReport;
      expect(late.totals).toMatchObject({ jobs: 5, cost: 2.04, includedCost: 0.62 });
      expect(late.jobs.map((j) => j.cost)).toEqual([1.64, 1.02]);
    },
  );

  test("sums the range's jobs, spend and providers, and compares spend with GitHub", async () => {
    const installationId = 8410;
    const { db, cookie } = await setUp("overview", installationId);
    const jobs = [
      // Two legs of one matrix job, and a failure.
      timing(installationId, { name: "test (node 22)" }),
      timing(installationId, { name: "test (node 24)" }),
      timing(installationId, { name: "lint", conclusion: "failure" }),
      // Read by the run history import: no stored cost, so the report prices it.
      timing(installationId, {
        name: "build",
        usageType: null,
        provider: null,
        costMicros: null,
        costBasis: null,
      }),
      // A Blacksmith 4 vCPU runner compares with GitHub's 4-core Linux runner.
      timing(installationId, {
        name: "e2e",
        labels: ["blacksmith-4vcpu-ubuntu-2404"],
        usageType: 2,
        provider: "blacksmith",
        costMicros: 8_000,
      }),
      // A connected machine's job is free and left out of the comparison.
      timing(installationId, {
        name: "deploy",
        labels: ["rr-abc"],
        machineId: "machine-1",
        usageType: 4,
        provider: "machine",
        costMicros: 0,
      }),
    ];
    // One at a time: a job_timing row has more columns than D1 takes variables for six.
    for (const job of jobs) await db.insert(schema.jobTiming).values(job);

    const res = await testing.call(env, "/overview?days=7", cookie);
    expect(res.status).toBe(200);
    const report = (await res.json()) as OverviewReport;

    const linux2 = BASE_BOOK.usd("github", "linux-2-core", COMPLETED)!;
    const linux4 = BASE_BOOK.usd("github", "linux-4-core", COMPLETED)!;
    const imported = 2 * linux2;
    expect(report.days).toBe(7);
    expect(report.totals).toMatchObject({
      jobs: 6,
      failed: 1,
      runP50Ms: median(120_000),
      waitP50Ms: median(10_000),
      minutes: 12,
    });
    // Blacksmith's included minutes cover its job; the account's GitHub plan isn't known.
    expect(report.totals.cost).toBeCloseTo(0.036 + imported, 2);
    expect(report.totals.includedCost).toBeCloseTo(0.008, 2);
    expect(report.totals.githubCost).toBeCloseTo(0.036 + imported + 2 * linux4, 2);
    expect(report.totals.githubIncludedCost).toBe(0);
    expect(report.included).toEqual([
      { provider: "blacksmith", minutes: 3000, usd: null, platforms: null, cost: 0.01 },
    ]);
    // Nothing ran in the week before.
    expect(report.prior).toMatchObject({ jobs: 0, cost: 0, runP50Ms: null, githubCost: null });

    expect(report.buckets.reduce((sum, bucket) => sum + bucket.jobs, 0)).toBe(6);
    expect(report.buckets.at(-1)!.jobs).toBe(6);

    expect(report.comparison.systems).toEqual([
      expect.objectContaining({ system: "linux", jobs: 5 }),
    ]);
    expect(report.comparison.skipped).toEqual([{ reason: "machine", jobs: 1, cost: 0 }]);

    expect(report.providers.map((p) => [p.provider, p.jobs])).toEqual([
      ["github", 4],
      ["blacksmith", 1],
      ["machine", 1],
    ]);

    // The matrix legs are one job, with both runs' spend.
    expect(report.jobs[0]).toMatchObject({ job: "test", workflow: "CI", runs: 2, avgMs: 120_000 });
    expect(report.jobs[0]!.cost).toBeCloseTo(0.024, 2);
    expect(report.jobs.map((job) => job.job)).toContain("deploy");
  });

  test("prices only the actual seconds without a stored cost, including late jobs", async () => {
    const installationId = 98200;
    const { db, cookie } = await setUp("unpriced", installationId, installationId);
    const now = Date.now();
    const day = utcDay(now) - 5 * DAY_MS;
    const end = day + 4 * HOUR_MS;
    const path = `/overview?from=${day}&to=${day + 2 * DAY_MS}&origin=${day}`;
    expect((await testing.call(env, path, "")).status).toBe(401);
    const job = (seconds: number, costMicros: number | null) =>
      timing(installationId, {
        repositoryId: installationId,
        labels: ["depot-ubuntu-24.04-4"],
        usageType: 2,
        provider: "depot",
        costMicros,
        costBasis: costMicros === null ? null : 1,
        queuedAt: new Date(end - seconds * 1000 - 5000),
        startedAt: new Date(end - seconds * 1000),
        completedAt: new Date(end),
      });
    for (let i = 0; i < 100; i++)
      await db.insert(schema.jobTiming).values([job(60, 12000), job(1, null)]);
    const check = async (runs: number, cost: number) => {
      const response = await testing.call(env, path, cookie);
      expect(response.status).toBe(200);
      const report = (await response.json()) as OverviewReport;
      expect(report.totals).toMatchObject({ jobs: runs, cost });
      expect(report.jobs).toMatchObject([{ runs, cost }]);
    };
    await check(200, 1.22);
    await db
      .insert(schema.jobRollupState)
      .values({ installationId, builtThrough: new Date(day), detailBuiltThrough: new Date(day) });
    while (await runJobRollup(db, installationId, now)) {}
    await check(200, 1.22);
    for (const table of [schema.jobRollupHour, schema.jobDetailDay]) {
      const rows = await db
        .select({ runMs: table.runMs, rounded: table.unpricedMinutes, stored: table.costMicros })
        .from(table)
        .where(sql`installation_id = ${installationId}`)
        .orderBy(table.runMs);
      expect(rows).toEqual([
        { runMs: 100000, rounded: 100, stored: 0 },
        { runMs: 6000000, rounded: 0, stored: 1200000 },
      ]);
    }
    // A legacy row has only a total duration. Read it as before, then rebuild it from jobs.
    for (const table of [schema.jobRollupHour, schema.jobDetailDay]) {
      await db.delete(table).where(sql`installation_id = ${installationId} and costed_jobs > 0`);
      await db
        .update(table)
        .set({
          jobs: 200,
          runMs: 6100000,
          roundedMinutes: 200,
          costedJobs: 100,
          costMicros: 1200000,
        })
        .where(sql`installation_id = ${installationId}`);
    }
    await check(200, 1.81);
    const rebuild = async () => {
      await db
        .update(schema.jobRollupState)
        .set({ dirtyDays: [day] })
        .where(sql`installation_id = ${installationId}`);
      await runJobRollup(db, installationId, now);
    };
    await rebuild();
    await check(200, 1.22);
    // A discounted receipt, a zero-dollar receipt and a minute without a price.
    await db.insert(schema.jobTiming).values([job(60, 8000), job(60, 0), job(60, null)]);
    await rebuild();
    await check(203, 1.24);
    await db.insert(schema.githubRepository).values({
      installationId,
      id: 98201,
      fullName: "acme/public",
      private: false,
      githubStateAt: new Date(now),
    });
    await db.insert(schema.jobTiming).values(
      [job(60, 8000), job(60, null)].map((row) => ({
        ...row,
        repositoryId: 98201,
        repositoryFullName: "acme/public",
      })),
    );
    await rebuild();
    const mixed = (await (await testing.call(env, path, cookie)).json()) as OverviewReport;
    expect(mixed.totals).toMatchObject({ jobs: 205, cost: 1.26 });
    expect(mixed.jobs.map((j) => j.cost)).toEqual([1.24, 0.02]);
  });

  test("reads the same from the built rollup as from job_timing", async () => {
    const installationId = 8412;
    const { db, cookie } = await setUp("overview-rollup", installationId, 813);
    const now = Date.now();
    // Noon UTC two and three days ago: hours and days the rollup has built once it's caught up.
    const days = [2, 3].map((ago) => utcDay(now) - ago * DAY_MS + 12 * HOUR_MS);
    for (const [i, at] of days.entries())
      for (const job of [
        timing(installationId, { name: "test (node 22)", repositoryId: 813 }),
        timing(installationId, { name: "lint", repositoryId: 813, conclusion: "failure" }),
        timing(installationId, {
          name: "build",
          repositoryId: 813,
          labels: ["blacksmith-4vcpu-ubuntu-2404"],
          usageType: 2,
          provider: "blacksmith",
          costMicros: null,
          costBasis: null,
        }),
      ])
        await db.insert(schema.jobTiming).values({
          ...job,
          queuedAt: new Date(at - (i + 3) * 60_000),
          startedAt: new Date(at - (i + 2) * 60_000),
          completedAt: new Date(at),
        });

    const read = async () => {
      const from = utcDay(now) - 7 * DAY_MS;
      const res = await testing.call(
        env,
        `/overview?from=${from}&to=${now}&origin=${from}`,
        cookie,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as OverviewReport;
    };
    const fromJobs = await read();
    // The range's percentiles span both bars, one with two-minute jobs and one with three.
    expect(fromJobs.totals).toMatchObject({
      jobs: 6,
      runP50Ms: median(120_000),
      runP90Ms: median(180_000),
    });

    // Built from four days back, it reads the same.
    await db.insert(schema.jobRollupState).values({
      installationId,
      builtThrough: new Date(utcDay(now) - 4 * DAY_MS),
      detailBuiltThrough: new Date(utcDay(now) - 4 * DAY_MS),
    });
    while (await runJobRollup(db, installationId, now));
    expect(await db.$count(schema.jobDetailDay, sql`installation_id = ${installationId}`)).toBe(6);
    expect(await read()).toEqual(fromJobs);

    // A job written to a built day counts once the day is built again.
    const markDirty = (dirtyDays: number[]) =>
      db
        .update(schema.jobRollupState)
        .set({ dirtyDays })
        .where(sql`installation_id = ${installationId}`);
    const late = timing(installationId, { name: "lint", repositoryId: 813 });
    await db.insert(schema.jobTiming).values({ ...late, completedAt: new Date(days[0]!) });
    await markDirty([utcDay(days[0]!)]);
    expect(await read()).toEqual(fromJobs);

    // With more days marked than the daily safety net marks, it counts right away.
    await markDirty([2, 3, 4, 5].map((ago) => utcDay(now) - ago * DAY_MS));
    const withLate = await read();
    expect(withLate.totals.jobs).toBe(7);
    expect(withLate.jobs.find((job) => job.job === "lint")).toMatchObject({ runs: 3 });
    for (let i = 0; i < 4; i++) await runJobRollup(db, installationId, now);

    // Once every day is built, the jobs can go: every row comes from the rollup.
    await db.run(sql`delete from job_timing where installation_id = ${installationId}`);
    expect(await read()).toEqual(withLate);
  });

  test("takes GitHub's included minutes off what its jobs cost, on both lines", async () => {
    const installationId = 8413;
    const { db, cookie } = await setUp("overview-included", installationId, 814);
    // GitHub Free includes 2,000 minutes a month: $12 of ubuntu-latest.
    await db
      .insert(schema.actionsBilling)
      .values({ installationId, plan: "free", checkedAt: new Date() });
    for (const costMicros of [10_000_000, 4_000_000])
      await db
        .insert(schema.jobTiming)
        .values(timing(installationId, { repositoryId: 814, costMicros }));

    const res = await testing.call(env, "/overview?days=7", cookie);
    const report = (await res.json()) as OverviewReport;
    expect(report.totals).toMatchObject({
      cost: 2,
      includedCost: 12,
      comparedCost: 2,
      githubCost: 2,
      githubIncludedCost: 12,
    });
    expect(report.providers).toEqual([
      expect.objectContaining({ provider: "github", cost: 2, includedCost: 12 }),
    ]);
    expect(report.included).toEqual([
      { provider: "github", minutes: 2000, usd: null, platforms: null, cost: 12 },
    ]);
    // The top jobs stay at list price.
    expect(report.jobs[0]!.cost).toBe(14);
  });

  // Needs a few hours of this month before the range.
  test.skipIf(Date.now() - cycleStart(new Date()).getTime() < 6 * HOUR_MS)(
    "counts the minutes jobs used earlier in the month, before the range",
    async () => {
      const installationId = 8414;
      const { db, cookie } = await setUp("overview-included-lead", installationId, 815);
      await db
        .insert(schema.actionsBilling)
        .values({ installationId, plan: "free", checkedAt: new Date() });
      const from = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
      const job = (completed: number, costMicros: number) => ({
        ...timing(installationId, { repositoryId: 815, costMicros }),
        queuedAt: new Date(completed - 130_000),
        startedAt: new Date(completed - 120_000),
        completedAt: new Date(completed),
      });
      // Three hours before the range, out of the range before it too.
      await db.insert(schema.jobTiming).values(job(from - 3 * HOUR_MS, 10_000_000));
      await db.insert(schema.jobTiming).values(job(from + 60_000, 4_000_000));

      const res = await testing.call(
        env,
        `/overview?from=${from}&to=${Date.now()}&origin=${from}`,
        cookie,
      );
      const report = (await res.json()) as OverviewReport;
      expect(report.totals).toMatchObject({ jobs: 1, cost: 2, includedCost: 2 });
    },
  );

  // Needs a few hours of this month before the range.
  test.skipIf(Date.now() - cycleStart(new Date()).getTime() < 6 * HOUR_MS)(
    "counts the hour where the range before ends once",
    async () => {
      const installationId = 8415;
      const { db, cookie } = await setUp("overview-included-edge", installationId, 816);
      await db
        .insert(schema.actionsBilling)
        .values({ installationId, plan: "free", checkedAt: new Date() });
      // The range starts half an hour into an hour, so that hour's row is in both ranges' reads.
      const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
      const from = hour + 30 * 60_000;
      const job = (completed: number, costMicros: number) => ({
        ...timing(installationId, { repositoryId: 816, costMicros }),
        queuedAt: new Date(completed - 130_000),
        startedAt: new Date(completed - 120_000),
        completedAt: new Date(completed),
      });
      await db.insert(schema.jobTiming).values(job(hour + 40 * 60_000, 10_000_000));
      await db.insert(schema.jobTiming).values(job(hour + 70 * 60_000, 4_000_000));
      // Built into hour rows, which a read takes whole.
      await db.insert(schema.jobRollupState).values({
        installationId,
        builtThrough: new Date(utcDay(hour)),
        detailBuiltThrough: new Date(utcDay(hour)),
      });
      while (await runJobRollup(db, installationId, Date.now()));

      const res = await testing.call(
        env,
        `/overview?from=${from}&to=${Date.now()}&origin=${from}`,
        cookie,
      );
      const report = (await res.json()) as OverviewReport;
      // $12 of GitHub Free's minutes cover the first $10 and $2 of the next $4.
      expect(report.totals).toMatchObject({ jobs: 2, cost: 2, includedCost: 12 });
    },
  );

  test("counts Tuist's macOS and Linux minutes apart", async () => {
    const installationId = 8416;
    const { db, cookie } = await setUp("overview-included-tuist", installationId, 817);
    for (const labels of [["tuist-macos"], ["tuist-linux"]])
      await db.insert(schema.jobTiming).values(
        timing(installationId, {
          repositoryId: 817,
          labels,
          usageType: 2,
          provider: "tuist",
          costMicros: 100_000,
        }),
      );

    const res = await testing.call(env, "/overview?days=7", cookie);
    const report = (await res.json()) as OverviewReport;
    expect(report.totals).toMatchObject({ cost: 0, includedCost: 0.2 });
    expect(report.included).toEqual([
      expect.objectContaining({ provider: "tuist", minutes: 100, platforms: ["mac"], cost: 0.1 }),
      expect.objectContaining({ provider: "tuist", minutes: 2500, platforms: ["x64", "arm"] }),
    ]);
  });

  test("prices the same labels once per rate, keeping stored costs and public jobs separate", async () => {
    const installationId = 8430;
    const { db, cookie } = await setUp("overview-rates", installationId, 830);
    await db.insert(schema.githubRepository).values({
      id: 831,
      installationId,
      fullName: "acme/oss",
      private: false,
      githubStateAt: new Date(),
    });
    const changed = utcDay(Date.now()) - DAY_MS;
    // Two minutes apiece. One stored cost, one imported job before the change, two at the new
    // price and a free one on the same runner in a public repo.
    for (const [hour, repositoryId, costMicros] of [
      [-2, 830, 500_000],
      [-1, 830, null],
      [0, 830, null],
      [1, 830, null],
      [1, 831, null],
    ] as const) {
      const end = changed + hour * HOUR_MS;
      await db.insert(schema.jobTiming).values(
        timing(installationId, {
          repositoryId,
          repositoryFullName: repositoryId === 831 ? "acme/oss" : "acme/app",
          costMicros,
          costBasis: costMicros === null ? null : 1,
          queuedAt: new Date(end - 130_000),
          startedAt: new Date(end - 120_000),
          completedAt: new Date(end),
        }),
      );
    }
    const usd = vi.fn((_provider: string, _rate: string, at: number) =>
      at < changed ? 0.01 : 0.02,
    );
    const book = vi.spyOn(prices, "loadWorkspacePriceBook").mockResolvedValueOnce({
      ...BASE_BOOK,
      changes: [changed],
      usd,
    });
    try {
      const res = await testing.call(env, "/overview?days=7", cookie);
      expect(res.status).toBe(200);
      const report = (await res.json()) as OverviewReport;
      expect(report.totals).toMatchObject({ jobs: 5, cost: 0.6, githubCost: 0.6 });
      expect(report.jobs).toMatchObject([
        { repository: "acme/app", cost: 0.6 },
        { repository: "acme/oss", cost: 0 },
      ]);
      expect(usd).toHaveBeenCalledTimes(2);
    } finally {
      book.mockRestore();
    }
  });

  test("counts jobs to the second where the provider bills so, but not GitHub's side", async () => {
    const installationId = 8429;
    const { db, cookie } = await setUp("overview-seconds", installationId, 829);
    const label = "depot-ubuntu-24.04-4";
    // 90 seconds each: one with its stored cost, one the report prices.
    const depot = {
      repositoryId: 829,
      labels: [label],
      startedAt: new Date(COMPLETED - 90_000),
      usageType: 2,
      provider: "depot",
    };
    const perMinute = listRate(BASE_BOOK, "depot", label, COMPLETED)!;
    await db
      .insert(schema.jobTiming)
      .values(timing(installationId, { ...depot, costMicros: Math.round(1.5e6 * perMinute) }));
    await db
      .insert(schema.jobTiming)
      .values(timing(installationId, { ...depot, costMicros: null, costBasis: null }));

    const res = await testing.call(env, "/overview?days=7", cookie);
    const { totals } = (await res.json()) as OverviewReport;
    expect(totals.minutes).toBe(3);
    expect(totals.cost + totals.includedCost).toBeCloseTo(3 * perMinute, 2);
    const github = BASE_BOOK.usd("github", "linux-4-core", COMPLETED)!;
    expect(totals.githubCost).toBeCloseTo(4 * github, 2);
  });

  test("is behind the overview flag", async () => {
    const { cookie } = await setUp("overview-off", 8411, 812);
    const res = await testing.call({ ...env, FLAGS_ALL_ON: undefined }, "/overview", cookie);
    expect(res.status).toBe(404);
  });
});

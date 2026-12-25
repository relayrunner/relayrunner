import { catalogListedPrices } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { forgetPriceBook } from "../providers/prices/prices.ts";
import { jobEstimates } from "../reports/job-estimates.ts";
import { jobTimesReport } from "../reports/job-times.ts";
import { forgetReportCache } from "../report-cache.ts";
import { performanceReport } from "../reports/runs.ts";
import { withPrior } from "../reports/report-window.ts";
import { routerFlow } from "../reports/router-flow.ts";
import { hostedLabelUse, routerSetup } from "../reports/router-setup.ts";
import { resolveRunnerOrder } from "../routing/runner-orders.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { resaveReportDay, saveNextReportDays } from "./job-report-days.ts";
import { markDirtyTimes, markJobsDirty, oldestRollupDay, writeMarked } from "./job-rollup-dirty.ts";
import { runJobRollup } from "./job-rollup.ts";

let env: Env;
let db: Db;
let ids = 60_000_000;

beforeAll(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
});

// Midday, so the window starts inside a day and today is partly over.
const NOW = utcDay(Date.now()) - DAY_MS / 2;
const TODAY = utcDay(NOW);

type Timing = typeof schema.jobTiming.$inferInsert;
type Run = typeof schema.workflowRun.$inferInsert;

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `saved-${crypto.randomUUID().slice(0, 8)}`;
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

const RUNNERS = [
  ["ubuntu-latest"],
  ["blacksmith-4vcpu-ubuntu-2404"],
  ["self-hosted", "linux"],
  ["macos-15"],
];

function timing(installationId: number, completedAt: number, job: Partial<Timing> = {}): Timing {
  ids += 1;
  return {
    id: ids,
    installationId,
    repositoryId: installationId * 10,
    repositoryFullName: "acme/app",
    runId: ids,
    runAttempt: 1,
    workflowName: "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    queuedAt: new Date(completedAt - 90_000),
    startedAt: new Date(completedAt - 60_000),
    completedAt: new Date(completedAt),
    ...job,
  };
}

/** Jobs of every kind the reports tell apart, spread over the last 16 days, and their picks. */
async function fill(ws: { id: string; installationId: number }) {
  const repos = [ws.installationId * 10, ws.installationId * 10 + 1];
  await db.insert(schema.githubRepository).values(
    repos.map((id, i) => ({
      id,
      installationId: ws.installationId,
      fullName: `acme/${i ? "oss" : "app"}`,
      private: i === 0,
      githubStateAt: new Date(),
    })),
  );
  for (let i = 0; i < 640; i += 1) {
    // Runs of four jobs, some of them across midnight.
    const run = Math.floor(i / 4);
    const completedAt = NOW - 1 - i * 36 * 60_000 - (i % 7) * 1_000;
    const repo = run % 3 === 0 ? 1 : 0;
    const labels = RUNNERS[(run + (i % 2)) % RUNNERS.length]!;
    const pick = i % 4 === 3 && run % 2 === 0;
    await db.insert(schema.jobTiming).values(
      timing(ws.installationId, completedAt, {
        repositoryId: repos[repo],
        repositoryFullName: `acme/${repo ? "oss" : "app"}`,
        runId: ws.installationId * 1_000 + run,
        workflowName: run % 11 === 0 ? null : run % 5 ? "CI" : "Deploy",
        name: pick ? "relay / RelayRunner" : i % 4 === 1 ? "test (node 24)" : `job ${i % 4}`,
        labels: pick ? ["relayrunner"] : labels,
        startedAt: new Date(completedAt - ((i % 13) + 1) * 47_000),
        queuedAt: i % 17 === 0 ? null : new Date(completedAt - 20 * 60_000),
        ...(i % 9 === 0 && { conclusion: "failure" }),
        // Never picked up.
        ...(i % 19 === 0 && { conclusion: "cancelled", startedAt: null, runnerName: null }),
        ...(i % 23 === 0 && { conclusion: "skipped" }),
      }),
    );
    if (pick)
      await db.insert(schema.routeDecision).values({
        workspaceId: ws.id,
        repositoryId: repos[repo]!,
        runId: ws.installationId * 1_000 + run,
        runAttempt: 1,
        pickJobId: `pick-${ws.id}-${run}`,
        step: "github",
        runner: labels[0]!,
        skipped: run % 4 ? [] : [{ key: "machine", reason: "machine_full" }],
        notInOrder: [],
        machine: [],
        github: ["ubuntu-latest"],
        waitedAt: run % 8 === 0 ? new Date(completedAt) : null,
      });
  }
  await fillRuns(ws.installationId);
}

// Lists in one order: reports break ties by which day they read first. Sums of dollars differ in
// their last digits by the order they were added in.
function ordered(value: unknown): unknown {
  if (typeof value === "number") return Number(value.toPrecision(12));
  if (Array.isArray(value))
    return value
      .map(ordered)
      .map((item) => [JSON.stringify(item), item] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, item]) => item);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}

const window = { from: NOW - 7 * DAY_MS, to: NOW };

function workflowRun(installationId: number, updatedAt: number, run: Partial<Run> = {}): Run {
  ids += 1;
  return {
    id: ids,
    runAttempt: 1,
    installationId,
    repositoryId: installationId * 10,
    repositoryFullName: "acme/app",
    workflowName: "CI",
    event: "push",
    headSha: "abc",
    status: "completed",
    conclusion: "success",
    htmlUrl: "https://github.com/acme/app",
    runStartedAt: new Date(updatedAt - 30 * 60_000),
    githubUpdatedAt: new Date(updatedAt),
    ...run,
  };
}

/** GitHub's own rows for most of the installation's runs, and for a few that had no jobs. */
async function fillRuns(installationId: number) {
  const jobs = await db.query.jobTiming.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
  });
  const rows = [2, 3, 5].map((days) =>
    workflowRun(installationId, NOW - days * DAY_MS, { conclusion: "skipped" }),
  );
  for (const [id, ofRun] of Map.groupBy(jobs, (job) => job.runId)) {
    const [{ repositoryId, repositoryFullName, workflowName }] = ofRun as [(typeof ofRun)[0]];
    const last = Math.max(...ofRun.map((job) => job.completedAt!.getTime()));
    const failed = ofRun.some((job) => job.conclusion === "failure");
    // Some were never stored, and some never heard that they completed.
    if (id % 7 === 0) continue;
    rows.push(
      workflowRun(installationId, last + 2_000, {
        id,
        repositoryId,
        repositoryFullName,
        workflowName,
        runStartedAt: new Date(last - (10 + (id % 11)) * 60_000),
        conclusion: failed ? "failure" : "success",
        ...(id % 10 === 0 && { status: "in_progress", conclusion: null }),
      }),
    );
  }
  for (const row of rows) await db.insert(schema.workflowRun).values(row);
}

const estimatesOf = async (workspaceId: string) =>
  jobEstimates(db, workspaceId, await resolveRunnerOrder(db, workspaceId), undefined, NOW);

async function reports(workspaceId: string) {
  forgetReportCache();
  return ordered({
    performance: await performanceReport(db, workspaceId, withPrior(window)),
    times: await jobTimesReport(db, workspaceId, withPrior(window), {}, NOW),
    flow: await routerFlow(db, workspaceId, window, {}, NOW),
    setup: await routerSetup(db, workspaceId, NOW),
    labels: await hostedLabelUse(db, workspaceId, NOW - 10 * DAY_MS),
    estimates: await estimatesOf(workspaceId),
  }) as {
    performance: Awaited<ReturnType<typeof performanceReport>>;
    times: Awaited<ReturnType<typeof jobTimesReport>>;
    flow: Awaited<ReturnType<typeof routerFlow>>;
    setup: Awaited<ReturnType<typeof routerSetup>>;
    labels: Awaited<ReturnType<typeof hostedLabelUse>>;
    estimates: Awaited<ReturnType<typeof estimatesOf>>;
  };
}

const jobsIn = (flow: { links: { jobs: number }[] }) =>
  flow.links.reduce((sum, link) => sum + link.jobs, 0);

const savedRows = (installationId: number) =>
  db.query.jobReportDay.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
    orderBy: (t, { asc }) => [asc(t.day), asc(t.report)],
  });

/** Saves every day before today that has jobs, and returns how many. */
async function saveAll(installationId: number) {
  let days = 1;
  while (await saveNextReportDays(db, installationId, oldestRollupDay(NOW), TODAY)) days += 1;
  return days;
}

const upToDate = (installationId: number) =>
  db.insert(schema.jobRollupState).values({
    installationId,
    builtThrough: new Date(TODAY),
    detailBuiltThrough: new Date(TODAY),
  });

describe("saved report days", () => {
  test("each report answers from saved days as it does from every job", async () => {
    const ws = await workspace();
    await fill(ws);
    const before = await reports(ws.id);
    expect(jobsIn(before.flow)).toBeGreaterThan(200);
    expect(before.times.environments.some((env) => env.missed > 0)).toBe(true);
    expect(before.setup.workflows.some((row) => row.routedRuns > 0)).toBe(true);
    expect(before.labels.length).toBeGreaterThan(0);
    expect(before.estimates.jobs.length).toBeGreaterThan(0);
    const timed = before.performance.workflows.filter(
      (row) => row.wall?.trend != null && row.usd !== null,
    );
    expect(timed.length).toBeGreaterThan(0);

    expect(await saveAll(ws.installationId)).toBe(16);
    expect(await savedRows(ws.installationId)).toHaveLength(16 * 5);
    expect(await reports(ws.id)).toEqual(before);
  });

  test("the pages' requests answer the same once days are saved, for members only", async () => {
    const { cookie } = await testing.signIn(env);
    const slug = `saved-${crypto.randomUUID().slice(0, 8)}`;
    const { workspace: ws } = await testing.createWorkspace(env, cookie, slug, slug);
    await fill(ws);
    const paths = [
      "/usage/flow?days=7",
      "/job-times?days=7",
      `/workspaces/${ws.id}/router-setup`,
      `/workspaces/${ws.id}/provider-setup`,
      `/workspaces/${ws.id}/job-estimates`,
    ];
    const answers = async () => {
      forgetReportCache();
      const all = [];
      for (const path of paths) {
        const res = await testing.call(env, path, cookie);
        expect(res.status, path).toBe(200);
        // The window is the last seven days as of each request.
        const { from: _from, to: _to, ...body } = (await res.json()) as Record<string, unknown>;
        all.push(ordered(body));
      }
      return all;
    };
    const before = await answers();
    await saveAll(ws.installationId);
    expect(await answers()).toEqual(before);

    const stranger = await testing.signIn(env);
    expect((await testing.call(env, paths[2]!, stranger.cookie)).status).toBeGreaterThanOrEqual(
      400,
    );
    for (const path of paths.slice(0, 2))
      expect((await testing.call(env, path, "")).status).toBe(401);
  });

  test("reads only the hours around the saved days from job_timing", async () => {
    const ws = await workspace();
    await upToDate(ws.installationId);
    await fill(ws);
    await saveAll(ws.installationId);
    const before = await reports(ws.id);
    const day = TODAY - 2 * DAY_MS;
    const onDay = sql`completed_at >= ${day} and completed_at < ${day + DAY_MS}`;

    // A change nobody marks isn't seen, which shows the day's jobs aren't read.
    await db.run(sql`update job_timing set workflow_name = 'Renamed'
      where installation_id = ${ws.installationId} and ${onDay}`);
    expect(await reports(ws.id)).toEqual(before);

    // Marked, the day is read from job_timing until it's saved again.
    await markJobsDirty(db, ws.installationId, onDay, NOW);
    const marked = await reports(ws.id);
    expect(marked.setup.workflows.map((row) => row.workflow)).toContain("Renamed");
    expect(marked.times.workflows.map((row) => row.workflow)).toContain("Renamed");
    await resaveReportDay(db, ws.installationId, day, TODAY);
    await db.run(sql`update job_rollup_state set dirty_days = '[]'
      where installation_id = ${ws.installationId}`);
    expect(await reports(ws.id)).toEqual(marked);
  });

  test("doesn't read the days without jobs between saved ones", async () => {
    const ws = await workspace();
    await upToDate(ws.installationId);
    for (const day of [5, 2])
      await db
        .insert(schema.jobTiming)
        .values(timing(ws.installationId, TODAY - day * DAY_MS + HOUR_MS));
    await saveAll(ws.installationId);
    const flow = async () => jobsIn(await routerFlow(db, ws.id, window, {}, NOW));
    expect(await flow()).toBe(2);

    // A job on a quiet day shows once its day is marked, before and after that's saved.
    const late = TODAY - 3 * DAY_MS;
    await db.insert(schema.jobTiming).values(timing(ws.installationId, late + HOUR_MS));
    expect(await flow()).toBe(2);
    await markJobsDirty(db, ws.installationId, sql`completed_at = ${late + HOUR_MS}`, NOW);
    expect(await flow()).toBe(3);
    await runJobRollup(db, ws.installationId, NOW);
    expect(await savedRows(ws.installationId)).toHaveLength(15);
    expect(await flow()).toBe(3);
  });

  test("filters read every job, and prices follow a repo's visibility today", async () => {
    const ws = await workspace();
    await fill(ws);
    const filtered = await routerFlow(db, ws.id, window, { workflow: "Deploy" }, NOW);
    const before = await routerFlow(db, ws.id, window, {}, NOW);
    await saveAll(ws.installationId);
    expect(jobsIn(filtered)).toBeLessThan(jobsIn(before));
    expect(ordered(await routerFlow(db, ws.id, window, { workflow: "Deploy" }, NOW))).toEqual(
      ordered(filtered),
    );

    await db
      .update(schema.githubRepository)
      .set({ private: false })
      .where(sql`installation_id = ${ws.installationId}`);
    const cost = (flow: typeof before) => flow.links.reduce((sum, link) => sum + link.cost, 0);
    expect(cost(await routerFlow(db, ws.id, window, {}, NOW))).toBeLessThan(cost(before));
  });

  test("job estimates follow a repo's visibility and its first pick after its days are saved", async () => {
    const ws = await workspace();
    await fill(ws);
    const [app, oss] = [ws.installationId * 10, ws.installationId * 10 + 1];
    // Nothing of the second repo's was routed yet.
    await db.run(sql`update route_decision set repository_id = -repository_id
      where repository_id = ${oss}`);
    await saveAll(ws.installationId);
    const repos = async () =>
      new Set((await estimatesOf(ws.id)).jobs.map(({ repositoryId }) => repositoryId));
    expect(await repos()).toEqual(new Set([app]));

    await db.run(sql`update route_decision set repository_id = -repository_id
      where repository_id = ${-oss}`);
    await db.run(sql`update github_repository set private = not private
      where installation_id = ${ws.installationId}`);
    // The saved days say none of the new picks placed a job until they're saved again.
    await db.run(sql`update job_report_day set version = 0
      where installation_id = ${ws.installationId} and day >= ${TODAY - 5 * DAY_MS}`);
    const partly = await estimatesOf(ws.id);
    expect(new Set(partly.jobs.map(({ repositoryId }) => repositoryId))).toEqual(
      new Set([app, oss]),
    );
    await db.run(sql`delete from job_report_day where installation_id = ${ws.installationId}`);
    const unsaved = await estimatesOf(ws.id);
    const timesOf = ({ jobs }: typeof unsaved) =>
      ordered(jobs.map(({ runs: _runs, ...job }) => job));
    expect(timesOf(partly)).toEqual(timesOf(unsaved));
  });

  // Each run that catches up does the rest of the hourly rollup too, so these wait for the hour.
  test.each(["job-estimates", "run-parts"])("saves %s a day an hour", async (report) => {
    const ws = await workspace();
    await fill(ws);
    await saveAll(ws.installationId);
    await db.run(sql`delete from job_report_day
      where installation_id = ${ws.installationId} and report = ${report}`);
    const saved = async () =>
      (await savedRows(ws.installationId)).filter((row) => row.report === report).length;
    for (const days of [1, 2]) {
      expect(await saveNextReportDays(db, ws.installationId, oldestRollupDay(NOW), TODAY)).toBe(
        false,
      );
      expect(await saved()).toBe(days);
    }
  });

  test("splits a day whose prices changed partway", async () => {
    const ws = await workspace();
    const noon = TODAY - 1.5 * DAY_MS;
    // The same job every hour that day.
    for (let hour = 0; hour < 24; hour += 1)
      await db.insert(schema.jobTiming).values(
        timing(ws.installationId, TODAY - 2 * DAY_MS + hour * HOUR_MS + HOUR_MS / 2, {
          labels: ["blacksmith-4vcpu-ubuntu-2404"],
        }),
      );
    // A price ten times higher from noon.
    const { entry, ...listed } = catalogListedPrices("blacksmith")!.find((price) =>
      price.labels?.includes("blacksmith-4vcpu-ubuntu-2404"),
    )!;
    const price = (id: string, factor: number, first: number, last: number) => ({
      id,
      provider: "blacksmith",
      priceKey: listed.key,
      item: listed.item,
      basis: listed.basis,
      unit: listed.unit,
      priceUsd: String(Number(listed.priceUsd) * factor),
      minimumSeconds: listed.minimumSeconds,
      incrementSeconds: listed.incrementSeconds,
      entry: { ...entry, price_usd: String(Number(listed.priceUsd) * factor), from: undefined },
      firstReadAt: new Date(first),
      lastReadAt: new Date(last),
    });
    await db.insert(schema.priceCheck).values({
      provider: "blacksmith",
      checkedAt: new Date(NOW),
      pricesReadAt: new Date(NOW),
      pricesSource: "provider",
    });
    await db
      .insert(schema.providerListedPrice)
      .values([
        price("saved-old", 1, TODAY - 30 * DAY_MS, noon - 1),
        price("saved-new", 10, noon, NOW),
      ]);
    forgetPriceBook();
    try {
      const flow = () => routerFlow(db, ws.id, window, {}, NOW);
      const before = await flow();
      expect(before.links).toMatchObject([{ jobs: 24, minutes: 24 }]);
      await saveAll(ws.installationId);
      expect(await flow()).toEqual(before);
      // Twelve jobs at each price, so not all at either.
      await db.run(sql`delete from provider_listed_price where id = 'saved-new'`);
      await db.run(sql`update provider_listed_price set last_read_at = ${NOW}`);
      forgetPriceBook();
      const flat = await flow();
      expect(before.links[0]!.cost / flat.links[0]!.cost).toBeCloseTo(5.5, 1);
    } finally {
      await db.delete(schema.providerListedPrice);
      await db.delete(schema.priceCheck);
      forgetPriceBook();
    }
  });

  test("keeps each job's newest 50 times, which are all a report uses", async () => {
    const ws = await workspace();
    const day = TODAY - DAY_MS;
    for (let i = 0; i < 70; i += 1)
      await db.insert(schema.jobTiming).values(
        timing(ws.installationId, day + HOUR_MS + i * 1_000, {
          startedAt: new Date(day + HOUR_MS + i * 1_000 - (i < 20 ? 600_000 : 60_000)),
        }),
      );
    const before = await jobTimesReport(db, ws.id, withPrior(window), {}, NOW);
    expect(before.environments[0]!.stat).toMatchObject({ runs: 70, samples: 50, p90Ms: 60_000 });
    await saveAll(ws.installationId);
    expect(await jobTimesReport(db, ws.id, withPrior(window), {}, NOW)).toEqual(before);
  });

  test("ignores days saved in another version, and builds them again", async () => {
    const ws = await workspace();
    await fill(ws);
    const before = await reports(ws.id);
    const days = await saveAll(ws.installationId);
    await db.run(sql`update job_report_day set version = 0, rows = 'old'
      where installation_id = ${ws.installationId}`);
    expect(await reports(ws.id)).toEqual(before);
    expect(await saveAll(ws.installationId)).toBe(days);
    expect((await savedRows(ws.installationId)).every((row) => row.version > 0)).toBe(true);
  });

  test("skips days without jobs, and drops days job_timing no longer holds", async () => {
    const ws = await workspace();
    const floor = oldestRollupDay(NOW);
    expect(await saveNextReportDays(db, ws.installationId, floor, TODAY)).toBe(false);
    expect(await savedRows(ws.installationId)).toEqual([]);
    for (const day of [floor, TODAY - 3 * DAY_MS, TODAY])
      await db.insert(schema.jobTiming).values(timing(ws.installationId, day + HOUR_MS));
    expect(await saveAll(ws.installationId)).toBe(2);
    const days = async () => [
      ...new Set((await savedRows(ws.installationId)).map((row) => row.day)),
    ];
    // Today isn't over.
    expect(await days()).toEqual([floor, TODAY - 3 * DAY_MS]);
    // Router setup and job estimates only look back a month.
    expect((await savedRows(ws.installationId)).map((row) => row.report)).toEqual([
      "job-times",
      "router-flow",
      "run-parts",
      "job-estimates",
      "job-times",
      "router-flow",
      "router-setup",
      "run-parts",
    ]);
    await saveNextReportDays(db, ws.installationId, floor + DAY_MS, TODAY);
    expect(await days()).toEqual([TODAY - 3 * DAY_MS]);
  });

  test("the rollup saves a day a run, and a marked day again", async () => {
    const ws = await workspace();
    await upToDate(ws.installationId);
    for (const day of [2, 3])
      await db
        .insert(schema.jobTiming)
        .values(timing(ws.installationId, TODAY - day * DAY_MS + HOUR_MS));
    expect(await runJobRollup(db, ws.installationId, NOW)).toBe(true);
    expect(await savedRows(ws.installationId)).toHaveLength(5);
    expect(await runJobRollup(db, ws.installationId, NOW)).toBe(false);
    const rows = await savedRows(ws.installationId);
    expect(rows).toHaveLength(10);

    await db
      .insert(schema.jobTiming)
      .values(timing(ws.installationId, TODAY - 2 * DAY_MS + 2 * HOUR_MS));
    await markJobsDirty(db, ws.installationId, sql`1`, NOW);
    await runJobRollup(db, ws.installationId, NOW);
    const again = await savedRows(ws.installationId);
    // Its newest marked day is the one with the new job.
    expect(again.slice(5).map((row) => row.rows)).not.toEqual(rows.slice(5).map((row) => row.rows));
    expect(again.slice(0, 5)).toEqual(rows.slice(0, 5));
  });

  test("keeps nothing read before a day was marked", async () => {
    const ws = await workspace();
    await upToDate(ws.installationId);
    const day = TODAY - 3 * DAY_MS;
    await db.insert(schema.jobTiming).values(timing(ws.installationId, day + HOUR_MS));
    // A job lands, and is marked, right after a run read its day.
    const late = async () => {
      const row = timing(ws.installationId, day + HOUR_MS);
      await writeMarked(
        db,
        markDirtyTimes(db, ws.installationId, [day + HOUR_MS], NOW),
        db.insert(schema.jobTiming).values(row),
      );
    };
    const lateAfterRead = () => {
      const all = db.all.bind(db);
      const spy = vi.spyOn(db, "all").mockImplementation((query) => {
        const answer = all(query);
        // The job times read, which is the first to list each job's samples.
        if (!new SQLiteAsyncDialect().sqlToQuery(query as SQL).sql.includes("as samples"))
          return answer;
        spy.mockRestore();
        return answer.then(async (rows) => {
          await late();
          return rows;
        }) as unknown as typeof answer;
      });
    };
    const flow = async () => jobsIn(await routerFlow(db, ws.id, window, {}, NOW));
    const clearMarks = () =>
      db.run(sql`update job_rollup_state set dirty_days = '[]'
        where installation_id = ${ws.installationId}`);

    // Not saved, even after another run took the mark away, but still to save.
    lateAfterRead();
    expect(await saveNextReportDays(db, ws.installationId, oldestRollupDay(NOW), TODAY)).toBe(true);
    expect((await savedRows(ws.installationId)).map((row) => row.report)).not.toContain(
      "job-times",
    );
    await clearMarks();
    await saveAll(ws.installationId);
    expect(await flow()).toBe(2);

    // The rollup leaves the mark when a job lands while the day is built again.
    await late();
    expect(await flow()).toBe(3);
    lateAfterRead();
    await runJobRollup(db, ws.installationId, NOW);
    expect(await flow()).toBe(4);
    const marks = async () =>
      (await db.query.jobRollupState.findFirst({
        where: (t, { eq }) => eq(t.installationId, ws.installationId),
      }))!.dirtyDays;
    expect(await marks()).toEqual([day]);
    await runJobRollup(db, ws.installationId, NOW);
    expect(await marks()).toEqual([]);
    expect(await flow()).toBe(4);
  });

  test("reads the days saved in another version between two of its own", async () => {
    const ws = await workspace();
    await fill(ws);
    const before = await reports(ws.id);
    await saveAll(ws.installationId);
    await db.run(sql`update job_report_day set version = 0, rows = 'old'
      where installation_id = ${ws.installationId}
        and day between ${TODAY - 5 * DAY_MS} and ${TODAY - 3 * DAY_MS}`);
    expect(await reports(ws.id)).toEqual(before);
  });

  test("counts runs as they are now, whenever their jobs' days were saved", async () => {
    const ws = await workspace();
    await upToDate(ws.installationId);
    const at = (days: number) => TODAY - days * DAY_MS + HOUR_MS;
    const job = async (days: number) => {
      const row = timing(ws.installationId, at(days));
      await db.insert(schema.jobTiming).values(row);
      return row;
    };
    const run = (days: number, row: Partial<Run>) =>
      db.insert(schema.workflowRun).values(workflowRun(ws.installationId, at(days), row));
    await job(2);
    const slow = await job(5);
    await run(5, { id: slow.runId, status: "queued", conclusion: null });
    const late = await job(4);
    // Skipped, on a day no job finished.
    await run(3, { conclusion: "skipped" });
    const wall = async (over = window) => {
      forgetReportCache();
      const { workflows } = await performanceReport(db, ws.id, withPrior(over));
      return workflows[0]!.wall;
    };
    const before = await wall();
    expect(before).toMatchObject({ runs: 3, successes: 2 });
    await saveAll(ws.installationId);
    expect(await wall()).toEqual(before);

    // A late webhook says one failed, and the other completes days after its job.
    await run(4, { id: late.runId, conclusion: "failure" });
    expect(await wall()).toMatchObject({ runs: 3, successes: 1 });
    await db.run(sql`update workflow_run set status = 'completed', conclusion = 'success',
      github_updated_at = ${TODAY + HOUR_MS} where id = ${slow.runId}`);
    expect(await wall()).toMatchObject({ runs: 4, successes: 2 });
    // A window that ended before then counts it from its job.
    expect(await wall({ from: at(6), to: at(3) })).toMatchObject({ runs: 2, successes: 1 });
  });

  test("reads every job while a deploy is ahead of the migration", async () => {
    const early = await testing.createTestEnv();
    const earlyDb = createDb(early.DB);
    const { cookie } = await testing.signIn(early);
    const ws = (await testing.createWorkspace(early, cookie, "early", "early")).workspace;
    await earlyDb.run(sql`drop table job_report_day`);
    await earlyDb
      .insert(schema.jobTiming)
      .values(timing(ws.installationId, TODAY - 2 * DAY_MS + HOUR_MS));
    expect((await routerSetup(earlyDb, ws.id, NOW)).workflows).toHaveLength(1);
    expect(await saveNextReportDays(earlyDb, ws.installationId, 0, TODAY)).toBe(false);
    await resaveReportDay(earlyDb, ws.installationId, TODAY - 2 * DAY_MS, TODAY);
  });
});

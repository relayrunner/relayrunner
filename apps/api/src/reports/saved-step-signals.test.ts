import type { SignalRunsReport, SignalsReport } from "@relayrunner/api-types";
import { eq, sql } from "drizzle-orm";
import { beforeEach, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { rollUpSignals } from "./signals.ts";

const TODAY = utcDay(Date.now());
const NOW = TODAY + HOUR_MS;
const { jobTiming, jobReportDay, signalDay, workflowRun, githubRepository } = schema;
let db: Db;
let env: Env;
let cookie: string;
let installationId: number;
let id = 60_000_000_000;

beforeEach(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  ({ cookie } = await testing.signIn(env));
  const { workspace } = await testing.createWorkspace(env, cookie, "Steps", "steps");
  installationId = workspace.installationId;
  await db.insert(githubRepository).values({
    id: 1,
    installationId,
    fullName: "acme/app",
    private: true,
    githubStateAt: new Date(NOW),
  });
});

type Job = typeof jobTiming.$inferInsert;
async function job(completedAt: number, more: Partial<Job> = {}) {
  id++;
  await db.insert(jobTiming).values({
    id,
    runId: id,
    runAttempt: 1,
    installationId,
    repositoryId: 1,
    repositoryFullName: "acme/app",
    workflowName: "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    runnerName: "runner",
    startedAt: new Date(completedAt - 2 * HOUR_MS),
    completedAt: new Date(completedAt),
    conclusion: "success",
    updatedAt: new Date(NOW),
    steps: [
      ["Run pnpm install", 2000],
      ["Run docker pull redis", 1900],
      ["Wait for Postgres", 1800],
    ],
    ...more,
  });
  return id;
}

// Count the step rows and JSON that actually cross the database boundary.
async function rebuild(now = NOW) {
  const read = vi.spyOn(db, "all");
  const write = vi.spyOn(db.$client, "batch");
  try {
    await rollUpSignals(db, installationId, now);
    const found = (await Promise.all(read.mock.results.map((result) => result.value))).flat();
    const jobs = found.filter((r) => "steps" in r);
    return {
      rows: jobs.length,
      raw: jobs.filter((r) => r.steps !== null).length,
      batches: write.mock.calls.length,
    };
  } finally {
    read.mockRestore();
    write.mockRestore();
  }
}

const waits = () =>
  db.select().from(signalDay).where(eq(signalDay.signal, "service-waits")).orderBy(signalDay.day);

test("a repeat reads only hits, prices them again and follows a run that arrived later", async () => {
  const run = await job(TODAY);
  await job(TODAY, { steps: [["Run tests", 60]] });
  await job(TODAY, { steps: [["Wait for Postgres", 120, 1]] });
  await job(TODAY, { steps: [["Wait for Postgres", 7300]] });
  await job(TODAY, { runnerName: null });
  await job(TODAY, { conclusion: "skipped" });
  await job(TODAY, { steps: null });
  expect(await rebuild()).toEqual({ rows: 4, raw: 4, batches: 1 });
  expect(await rebuild()).toEqual({ rows: 1, raw: 0, batches: 0 });
  expect(await waits()).toMatchObject([
    { count: 1, runMs: 1800000, workflowPath: null, cost: 0.18 },
  ]);

  await db.insert(workflowRun).values({
    id: run,
    runAttempt: 1,
    installationId,
    repositoryId: 1,
    repositoryFullName: "acme/app",
    workflowName: "CI",
    workflowPath: ".github/workflows/test.yml",
    startedByLogin: "ada",
    event: "push",
    headSha: "abc",
    status: "completed",
    githubUpdatedAt: new Date(NOW),
  });
  await db.update(githubRepository).set({ private: false });
  expect(await rebuild()).toEqual({ rows: 1, raw: 0, batches: 1 });
  expect(await waits()).toMatchObject([{ workflowPath: ".github/workflows/test.yml", cost: 0 }]);

  const read = async (query: string) => {
    const response = await testing.call(env, `/signals?days=7${query}`, cookie);
    expect(response.status).toBe(200);
    return ((await response.json()) as SignalsReport).signals;
  };
  const signals = await read("");
  expect(signals.map((signal) => signal.id)).toEqual(["serial-setup", "service-waits"]);
  expect(await read("&person=ada")).toEqual(signals);
  expect(await read("&person=bob")).toEqual([]);
  const path = `/signals/runs?days=7&in=acme/app&signal=service-waits&subject=${encodeURIComponent("CI › test")}`;
  const runs = await testing.call(env, path, cookie);
  expect((await runs.json()) as SignalRunsReport).toMatchObject({
    total: 1,
    runs: [{ jobId: run, runMs: 1800000 }],
  });
  expect((await testing.call(env, path, "")).status).toBe(401);
});

test("the first build reads history, then only new and changed jobs on either side of midnight", async () => {
  await job(TODAY - 15 * DAY_MS);
  const empty = await job(TODAY - 1, { steps: [] });
  expect(await rebuild()).toMatchObject({ rows: 2, raw: 2 });
  expect(await rebuild()).toEqual({ rows: 0, raw: 0, batches: 0 });
  const late = await job(TODAY - 2);
  await job(TODAY);
  expect(await rebuild()).toMatchObject({ rows: 2, raw: 2 });
  expect(await rebuild()).toEqual({ rows: 2, raw: 0, batches: 0 });

  // A job gone since the last build, and a previously empty one that finished again.
  await db.delete(jobTiming).where(eq(jobTiming.id, late));
  await db
    .update(jobTiming)
    .set({ steps: [["Run sleep 60", 60]], updatedAt: new Date(NOW + 1) })
    .where(eq(jobTiming.id, empty));
  expect(await rebuild()).toMatchObject({ rows: 2, raw: 1 });
  expect((await waits()).map((r) => r.runMs)).toEqual([1800000, 60000, 1800000]);

  // Missing coverage on one day and a classifier change on the other both fall back.
  await db.delete(jobReportDay).where(eq(jobReportDay.day, TODAY));
  await db.update(jobReportDay).set({ version: 0, rows: "old format" });
  expect(await rebuild()).toMatchObject({ rows: 2, raw: 2 });
  expect(await rebuild(TODAY + 3 * HOUR_MS)).toMatchObject({ rows: 1, raw: 0 });
  expect(await db.select().from(jobReportDay)).toMatchObject([{ day: TODAY }]);
  expect((await waits()).map((r) => r.runMs)).toEqual([1800000, 60000, 1800000]);
});

test("a worker without the saved days table still rolls up step signals", async () => {
  await db.run(sql`drop table job_report_day`);
  await job(TODAY);
  await rebuild();
  expect(await rebuild()).toEqual({ rows: 1, raw: 1, batches: 0 });
  expect(await waits()).toMatchObject([{ count: 1, runMs: 1800000 }]);
});

import {
  SIGNALS,
  type SignalId,
  type SignalRunsReport,
  type SignalsReport,
} from "@relayrunner/api-types";
import { desc } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { withHistoryDb } from "../history/index.ts";
import * as historySchema from "../history/schema.ts";
import { log } from "../log.ts";
import * as testing from "../testing.ts";
import { createTestHistory } from "../testing-history.ts";
import { HOUR_MS } from "../time.ts";
import { rollUpSignals } from "./signals.ts";

const NOW = Date.now();
const MINUTE = 60_000;
const RUNS = 60;
const DOWN = { connectionString: "postgres://postgres@127.0.0.1:1/postgres" };

type Job = typeof schema.jobTiming.$inferInsert;
type History = Awaited<ReturnType<typeof createTestHistory>>;

let history: History;
let env: Env;
let db: Db;
let cookie: string;
let installationId: number;
const info = vi.spyOn(log, "info");
const warn = vi.spyOn(log, "warn");

beforeAll(async () => {
  history = await createTestHistory();
});
beforeAll(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  ({ cookie } = await testing.signIn(env));
  const { workspace } = await testing.createWorkspace(env, cookie, "Signals", "signals");
  installationId = workspace.installationId;
  await fill();
  await copy(history);
});
afterAll(() => history.close());
beforeEach(() => {
  info.mockReset();
  warn.mockReset();
});

const repository = (run: number) => ({
  repositoryId: 10 + (run % 3 === 2 ? 1 : 0),
  repositoryFullName: run % 3 === 2 ? "acme/oss" : "acme/app",
});

/** Runs an hour apart that show every signal, on two repos, over the last three days. */
async function fill() {
  const jobs: Job[] = [];
  const runs: (typeof schema.workflowRun.$inferInsert)[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const started = NOW - (run + 6) * HOUR_MS - run * 1_013;
    const attempts = run % 5 === 0 ? 2 : 1;
    const isPush = run % 4 === 1;
    const addJob = (attempt: number, name: string, minutes: number, more: Partial<Job> = {}) => {
      const startedAt = started + (attempt - 1) * 3 * HOUR_MS;
      jobs.push({
        // Past 32 bits, like GitHub's.
        id: 60_000_000_000 + jobs.length,
        installationId,
        ...repository(run),
        runId: 50_000_000_000 + run,
        runAttempt: attempt,
        workflowName: run % 11 === 0 ? null : "CI",
        name,
        labels: ["ubuntu-latest"],
        conclusion: "success",
        runnerName: "runner",
        runnerGroupName: "GitHub Actions",
        queuedAt: new Date(startedAt - (run % 4) * 3 * MINUTE),
        startedAt: new Date(startedAt),
        completedAt: new Date(startedAt + minutes * MINUTE),
        ranSteps: true,
        ...more,
      });
    };
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const steps: Job["steps"] = [
        ["Run pnpm install", 400],
        ["Run sudo apt-get install -y jq", 300],
        ["Wait for Postgres", 200],
        ["Run tests", 200],
      ];
      // Goes on well after the others, and into the next run on its branch.
      addJob(attempt, "e2e", run % 6 === 0 ? 20 : 130, { steps });
      addJob(attempt, "lint", 0.2, { labels: ["rr-aaaaaaaaaaaa"], machineId: "machine-1" });
      for (const name of ["format", "spelling", "links"]) addJob(attempt, name, 0.3);
      if (attempts === 2)
        addJob(attempt, "flaky", 30, { conclusion: attempt === 1 ? "failure" : "success" });
      addJob(attempt, "build", 12, {
        labels: ["self-hosted", 'quo"ted'],
        ...(run % 4 === 0 && { conclusion: "failure", ranSteps: false }),
      });
      addJob(attempt, "pick", 0.1, { labels: ["RelayRunner"] });
      addJob(attempt, "never ran", 0, { conclusion: "skipped" });
      if (run % 7 === 0)
        for (let leg = 0; leg < 10; leg += 1) addJob(attempt, `test (${leg})`, 5 + leg);
      // Some runs were never stored.
      if (run % 13 === 12) continue;
      const startedAt = started + (attempt - 1) * 3 * HOUR_MS;
      runs.push({
        id: 50_000_000_000 + run,
        runAttempt: attempt,
        installationId,
        ...repository(run),
        workflowName: run % 11 === 0 ? null : "CI",
        workflowId: Math.floor(run / 4) % 2 ? 7 : null,
        workflowPath: ".github/workflows/ci.yml",
        defaultBranch: run % 2 ? "main" : null,
        displayTitle: ["docs: a guide", "Docs(api): a typo", "Fix a bug", null][run % 4],
        event: isPush ? "push" : "pull_request",
        headBranch: run % 9 === 0 ? "main" : "feature",
        // A push has the commit of a pull request's run.
        headSha: `sha-${isPush ? run - 1 : run}`,
        pullRequestNumber: isPush ? null : run % 20,
        ...(run % 2 ? { startedByLogin: "ada" } : { actorLogin: "renovate[bot]" }),
        status: "completed",
        conclusion: run % 10 === 0 ? "cancelled" : "success",
        runStartedAt: new Date(startedAt),
        githubUpdatedAt: new Date(startedAt + 140 * MINUTE),
      });
    }
  }
  const [first, ...rest] = [
    ...jobs.map((job) => db.insert(schema.jobTiming).values(job)),
    ...runs.map((run) => db.insert(schema.workflowRun).values(run)),
    ...[10, 11].map((id) =>
      db.insert(schema.githubRepository).values({
        id,
        installationId,
        fullName: id === 10 ? "acme/app" : "acme/oss",
        private: id === 10,
        githubStateAt: new Date(NOW),
      }),
    ),
    // Some say docs whatever their title, some say not, and some weren't read.
    ...Array.from({ length: 30 }, (_, i) =>
      db.insert(schema.pullRequestPaths).values({
        installationId,
        repositoryId: 10 + (i % 2),
        pullRequestNumber: Math.floor(i / 2),
        headSha: "sha",
        areas: [["docs"], ["apps/web", "docs"], ["apps/api"], []][i % 4]!,
        docsOnly: i % 4 === 0,
        readAt: new Date(NOW),
      }),
    ),
  ];
  await db.batch([first!, ...rest]);
}

/** Copies the runs and jobs, or only the newest `jobs`. */
const copy = (to: History, jobs = 10_000) =>
  withHistoryDb(to, async (pg) => {
    await pg
      .insert(historySchema.jobTiming)
      .values(
        await db
          .select()
          .from(schema.jobTiming)
          .orderBy(desc(schema.jobTiming.completedAt))
          .limit(jobs),
      );
    await pg.insert(historySchema.workflowRun).values(await db.select().from(schema.workflowRun));
  });

/** The answer someone with the flag on gets, from this history database. */
async function load<T>(path: string, from?: { connectionString: string }) {
  // Without a history database, every flag on still reads D1.
  const bindings = { FLAGS_ALL_ON: "on", ...(from && { HISTORY: from }) };
  const res = await testing.call({ ...env, ...bindings } as Env, path, cookie);
  expect(res.status).toBe(200);
  return testing.ordered(await res.json()) as T;
}

const logged = (spy: typeof info, event: string) =>
  spy.mock.calls.filter(([name]) => name === event).map(([, , fields]) => fields);

describe("A filtered Signals page", () => {
  test("shows every signal, the same from Postgres as from D1", async () => {
    const path = "/signals?days=7&repo=acme/app";
    const expected = await load<SignalsReport>(path);
    expect(expected.signals.map(({ id }) => id).sort()).toEqual(Object.keys(SIGNALS).sort());
    expect(await load(path, history)).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test.each([
    "person=ada",
    "person=renovate[bot]",
    "branch=feature",
    "trigger=push",
    "trigger=rerun",
    "repo=acme/oss&workflow=CI",
    "repo=acme/app&trigger=pull_request&breakdown=0",
  ])("answers what D1 does for %j", async (filter) => {
    const path = `/signals?days=7&${filter}`;
    const expected = await load<SignalsReport>(path);
    expect(expected.totals.jobs).toBeGreaterThan(0);
    expect(expected.signals.length).toBeGreaterThan(0);
    expect(await load(path, history)).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("reads single jobs from Postgres", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      const { totals } = await load<SignalsReport>("/signals?days=7&repo=acme/app", some);
      expect(totals.jobs).toBeLessThan(4);
    } finally {
      await some.close();
    }
  });

  test("still answers when Postgres can't be reached", async () => {
    const path = "/signals?days=7&person=ada";
    expect(await load(path, DOWN)).toEqual(await load(path));
    expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
  });

  test("never asks Postgres for a folder's runs, or for the whole page", async () => {
    await rollUpSignals(db, installationId);
    for (const query of ["repo=acme/app&path=docs", ""]) {
      const { totals } = await load<SignalsReport>(`/signals?days=7&${query}`, DOWN);
      expect(totals.jobs).toBeGreaterThan(0);
    }
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("The runs behind a signal", () => {
  const path = (signal: string, subject: string) =>
    `/signals/runs?days=7&in=acme/app&signal=${signal}&subject=${encodeURIComponent(subject)}`;

  test.each(Object.keys(SIGNALS) as SignalId[])("are the same for %s", async (signal) => {
    // The page names each signal's rows.
    const { signals } = await load<SignalsReport>("/signals?days=7&repo=acme/app");
    const { subject } = signals.find(({ id }) => id === signal)!.rows[0]!;
    info.mockReset();
    const expected = await load<SignalRunsReport>(path(signal, subject));
    expect(expected.total).toBeGreaterThan(0);
    expect(await load(path(signal, subject), history)).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("refuses a signal it doesn't have, and anyone signed out", async () => {
    const bindings = { ...env, FLAGS_ALL_ON: "on", HISTORY: history } as unknown as Env;
    const status = async (to: string, as = "") => (await testing.call(bindings, to, as)).status;
    expect(await status(path("nope", "CI"), cookie)).toBe(400);
    expect(await status(path("short-jobs", "CI"))).toBe(401);
    expect(await status("/signals?days=7&repo=acme/app")).toBe(401);
    expect(logged(info, "history.report_read")).toEqual([]);
  });
});

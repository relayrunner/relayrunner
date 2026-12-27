import { BREAKDOWN_BY } from "@relayrunner/api-types";
import type { PriceBook } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { AppEnv } from "../app.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { withHistoryDb } from "../history/index.ts";
import * as historySchema from "../history/schema.ts";
import { saveNextReportDays } from "../ingest/job-report-days.ts";
import { oldestRollupDay } from "../ingest/job-rollup-dirty.ts";
import { log } from "../log.ts";
import * as testing from "../testing.ts";
import { createTestHistory } from "../testing-history.ts";
import { DAY_MS } from "../time.ts";
import { withJobSource } from "./job-source.ts";
import { pricePeriods } from "./runner-rates.ts";

const NOW = Date.now();
const TODAY = NOW - (NOW % DAY_MS);
const DOWN = { connectionString: "postgres://postgres@127.0.0.1:1/postgres" };

type Job = typeof schema.jobTiming.$inferInsert;
type Run = typeof schema.workflowRun.$inferInsert;
type History = Awaited<ReturnType<typeof createTestHistory>>;

let history: History;
let env: Env;
let db: Db;
let cookie: string;
let installationId: number;
let workspaceId: string;
const info = vi.spyOn(log, "info");
const warn = vi.spyOn(log, "warn");
const clock = vi.spyOn(Date, "now");

beforeAll(async () => {
  history = await createTestHistory();
});
beforeAll(async () => {
  env = await testing.createTestEnv();
  db = createDb(env.DB);
  ({ cookie } = await testing.signIn(env));
  const { workspace } = await testing.createWorkspace(env, cookie, "Source", "source");
  installationId = workspace.installationId;
  workspaceId = workspace.id;
  await fill();
  await copy(history);
});
afterAll(async () => {
  clock.mockRestore();
  await history.close();
});
beforeEach(() => {
  info.mockReset();
  warn.mockReset();
  // Two loads to compare read the same window, also when a 10-minute mark (settledWindow) passes
  // between them.
  clock.mockReturnValue(NOW);
});

const RUNNERS: { labels: string[]; runnerGroupName?: string; machineId?: string }[] = [
  { labels: ["ubuntu-latest"], runnerGroupName: "GitHub Actions" },
  { labels: ["self-hosted", "linux", 'quo"ted'] },
  // One machine's jobs, each with a label of its own.
  { labels: ["rr-aaaaaaaaaaaa"], machineId: "machine-1" },
  { labels: ["rr-bbbbbbbbbbbb"], machineId: "machine-1" },
  { labels: ["Blacksmith-2vcpu-ubuntu-2404"] },
];

const STARTERS: Partial<Run>[] = [
  { startedByLogin: "ada", headBranch: "main" },
  { startedByLogin: null, actorLogin: "renovate[bot]", headBranch: "renovate/x" },
  { startedByLogin: "ada", headBranch: "Claude/fix", event: "pull_request" },
  { startedByLogin: "grace", headBranch: null, event: "schedule" },
  { startedByLogin: "grace", headBranch: "x", agent: "codex,claude" },
];

/** Jobs, runs and picks with every kind of value the reports' SQL tells apart, over the last 16 days. */
async function fill() {
  const jobs: Job[] = [];
  const runs: Run[] = [];
  const picks: (typeof schema.routeDecision.$inferInsert)[] = [];
  for (let i = 0; i < 480; i += 1) {
    const run = Math.floor(i / 4);
    const end = NOW - 60_000 - i * 48 * 60_000 - (i % 7) * 1_013;
    const pick = i % 4 === 3 && run % 2 === 0;
    jobs.push({
      // Past 32 bits, like GitHub's.
      id: 60_000_000_000 + i,
      installationId,
      repositoryId: 10 + (run % 2),
      repositoryFullName: run % 2 ? "acme/oss" : "acme/app",
      runId: 50_000_000_000 + run,
      runAttempt: 1 + (run % 3 === 0 ? i % 2 : 0),
      workflowName: run % 11 === 0 ? null : run % 5 ? "CI" : "Deploy",
      name: i % 4 === 1 ? "test (node 24)" : i % 4 === 2 ? "test (node 26)" : "build",
      conclusion: ["success", "success", "failure", "cancelled", "success", "timed_out", null][
        i % 7
      ],
      runnerName: "runner",
      queuedAt: i % 17 === 0 ? null : new Date(end - 20 * 60_000),
      // Some finished as they started, and some clocks say before.
      startedAt: new Date(end - (i % 29 === 0 ? 0 : i % 31 === 0 ? -5_000 : (i % 13) * 47_001)),
      completedAt: new Date(end),
      ranSteps: i % 5 === 0 ? null : i % 3 === 0,
      ...(i % 6 === 0 && { costMicros: 1_200 * i, includedMicros: 40, costBasis: (i / 6) % 4 }),
      ...(i % 8 === 0 && { provider: "blacksmith", usageType: 1 }),
      ...RUNNERS[(run + i) % RUNNERS.length]!,
      ...(pick && { labels: ["RelayRunner"], machineId: null }),
      ...(i % 19 === 0 && { conclusion: "cancelled", startedAt: null, runnerName: null }),
      ...(i % 23 === 0 && { conclusion: "skipped" }),
    });
    // In capitals, as a runner order can name a label.
    if (pick)
      picks.push({
        workspaceId,
        repositoryId: 10 + (run % 2),
        runId: 50_000_000_000 + run,
        runAttempt: 1,
        pickJobId: `pick-${run}`,
        step: run % 4 ? "github" : null,
        runner: RUNNERS[(run + i - 1) % RUNNERS.length]!.labels[0]!.toUpperCase(),
        skipped: [],
        notInOrder: [],
        machine: [],
        github: [],
        createdAt: new Date(end - 21 * 60_000),
      });
    // Some runs were never stored.
    if (i % 4 === 0 && run % 7 !== 0)
      runs.push({
        id: 50_000_000_000 + run,
        runAttempt: 1,
        installationId,
        repositoryId: 10 + (run % 2),
        repositoryFullName: run % 2 ? "acme/oss" : "acme/app",
        workflowName: run % 5 ? "CI" : "Deploy",
        event: "push",
        headSha: "abc",
        status: run % 10 === 0 ? "in_progress" : "completed",
        conclusion: run % 10 === 0 ? null : run % 4 ? "success" : "failure",
        runStartedAt: run % 13 === 0 ? null : new Date(end - 30 * 60_000),
        githubUpdatedAt: new Date(end + 2_000),
        ...STARTERS[run % STARTERS.length]!,
      });
  }
  const [first, ...rest] = [
    ...jobs.map((job) => db.insert(schema.jobTiming).values(job)),
    ...runs.map((run) => db.insert(schema.workflowRun).values(run)),
    ...picks.map((pick) => db.insert(schema.routeDecision).values(pick)),
    db.insert(schema.githubRepository).values(
      ["acme/app", "acme/oss"].map((fullName, i) => ({
        id: 10 + i,
        installationId,
        fullName,
        private: i === 0,
        githubStateAt: new Date(NOW),
      })),
    ),
  ];
  await db.batch([first!, ...rest]);
}

/** Copies the runs, picks and jobs, or only the newest `jobs`, whose ids start at the newest. */
const copy = (to: History, jobs = 480) =>
  withHistoryDb(to, async (pg) => {
    await pg
      .insert(historySchema.jobTiming)
      .values(await db.select().from(schema.jobTiming).orderBy(schema.jobTiming.id).limit(jobs));
    await pg.insert(historySchema.workflowRun).values(await db.select().from(schema.workflowRun));
    await pg
      .insert(historySchema.routeDecision)
      .values(await db.select().from(schema.routeDecision));
  });

/** The report as someone with the flag on gets it, from this history database. */
async function load(query: string, from?: { connectionString: string }, path = "/job-times") {
  // Without a history database, every flag on still reads D1.
  const bindings = { FLAGS_ALL_ON: "on", ...(from && { HISTORY: from }) };
  const res = await testing.call({ ...env, ...bindings } as Env, `${path}${query}`, cookie);
  expect(res.status).toBe(200);
  return testing.ordered(await res.json());
}

const logged = (spy: typeof info, event: string) =>
  spy.mock.calls.filter(([name]) => name === event).map(([, , fields]) => fields);

describe("Job times from Postgres", () => {
  const FILTERS = [
    "",
    "&workflow=CI",
    "&person=ada",
    "&person=bots",
    "&branch=main",
    "&trigger=pull_request",
    "&agent=any",
    "&agent=none",
    "&agent=claude",
    "&workflow=CI&person=grace&agent=codex",
  ];

  test.each(FILTERS)("answers what D1 does for %j", async (filter) => {
    for (const jobsOnly of [true, false]) {
      const query = `?days=7&jobsOnly=${jobsOnly}${filter}`;
      const expected = (await load(query)) as { environments: unknown[] };
      expect(expected.environments.length).toBeGreaterThan(0);
      expect(await load(query, history)).toEqual(expected);
    }
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
    expect(logged(info, "history.report_read")).toHaveLength(2);
  });

  test("reads jobs from Postgres, and only with the flag on", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      const runs = (report: unknown) =>
        (report as { environments: { stat: { runs: number } }[] }).environments.reduce(
          (sum, { stat }) => sum + stat.runs,
          0,
        );
      const query = "/job-times?days=7&jobsOnly=true";
      const load = async (bindings: object) =>
        runs(await (await testing.call({ ...env, ...bindings } as Env, query, cookie)).json());
      expect(await load({ HISTORY: some, FLAGS_ALL_ON: "on" })).toBeLessThan(4);
      expect(await load({ HISTORY: some })).toBeGreaterThan(100);
    } finally {
      await some.close();
    }
  });

  test("reads from D1 while the newest jobs haven't been copied", async () => {
    const empty = await createTestHistory();
    try {
      expect(await load("?days=7", empty)).toEqual(await load("?days=7"));
      expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
    } finally {
      await empty.close();
    }
  });

  test("reads from D1 while the newest runs haven't been copied, but not when one just changed", async () => {
    const some = await createTestHistory();
    try {
      await copy(some);
      const query = "?days=7&jobsOnly=true&person=ada";
      const expected = await load(query);
      const newest = sql`(select max(github_updated_at) from workflow_run)`;
      const set = (to: SQL) =>
        withHistoryDb(some, (pg) =>
          pg.execute(sql`update workflow_run set github_updated_at = ${to}
            where github_updated_at = ${newest}`),
        );
      // As when D1 has already moved the run on.
      await set(sql`github_updated_at + 1`);
      expect(await load(query, some)).toEqual(expected);
      expect(logged(warn, "history.report_fell_back")).toEqual([]);

      await withHistoryDb(some, (pg) =>
        pg.execute(sql`delete from workflow_run where github_updated_at = ${newest}`),
      );
      expect(await load(query, some)).toEqual(expected);
      expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
    } finally {
      await some.close();
    }
  });

  test("reads from D1 when Postgres can't be reached, or stops answering partway", async () => {
    const expected = await load("?days=7");
    expect(await load("?days=7", DOWN)).toEqual(expected);
    expect(logged(warn, "history.report_fell_back")).toHaveLength(1);

    const broken = await createTestHistory();
    try {
      await copy(broken);
      // Runs are read after jobs.
      await withHistoryDb(broken, (pg) =>
        pg.execute(sql`alter table workflow_run drop column run_started_at`),
      );
      warn.mockClear();
      expect(await load("?days=7", broken)).toEqual(expected);
      expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
      // Only the database's own words: the query around them names people.
      expect(String(logged(warn, "history.report_fell_back")[0]!.error)).toBe(
        "error: column workflow_run.run_started_at does not exist",
      );
      expect(logged(info, "history.report_read")).toEqual([]);
    } finally {
      await broken.close();
    }
  });

  test("reads the rest from D1 once Postgres has taken too long", async () => {
    const some = await createTestHistory();
    const c = {
      env: { ...env, HISTORY: some, FLAGS_ALL_ON: "on" },
      var: { db, workspace: { id: "none", installationId } },
      set: () => {},
    } as unknown as Context<AppEnv>;
    try {
      await copy(some, 3);
      const jobs = await withJobSource(c, async (source) => {
        const count = async () => {
          const query = sql`select count(*) as jobs from ${schema.jobTiming}`;
          return (await source.all<{ jobs: number }>(query))[0]!.jobs;
        };
        const before = await count();
        clock.mockReturnValue(NOW + 11_000);
        return [before, await count()];
      });
      expect(jobs).toEqual([3, 480]);
      expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
    } finally {
      await some.close();
    }
  });

  test("the app Postgres pool can read alongside history for the Workflows tab", async () => {
    const query = "?days=14";
    const expected = await load(query);
    const app: Env = {
      ...env,
      APP_DATABASE: "postgres",
      APP_DB: {} as Hyperdrive,
      HISTORY: { connectionString: history.connectionString } as Hyperdrive,
      FLAGS_ALL_ON: "on",
    };
    const res = await testing.call(app, "/job-times" + query, cookie);
    expect(res.status).toBe(200);
    expect(testing.ordered(await res.json())).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
    expect((await testing.call(app, "/job-times" + query, "")).status).toBe(401);
  });

  test("adds the days saved in D1 to what it reads", async () => {
    const expected = await load("?days=7");
    for (let more = true; more;)
      more = await saveNextReportDays(db, installationId, oldestRollupDay(NOW), TODAY);
    expect(await load("?days=7", history)).toEqual(expected);
  });
});

describe("The Runs page", () => {
  type Runs = { runs: { usualMs: number | null }[] };

  test("reads usual times from Postgres, and the answer is D1's", async () => {
    const expected = (await load("?days=7", undefined, "/runs")) as Runs;
    expect(expected.runs.some((run) => run.usualMs !== null)).toBe(true);
    expect(await load("?days=7", history, "/runs")).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("lists runs from D1 even when Postgres doesn't have them", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      const list = async (from?: History) => {
        const { runs } = (await load("?days=7", from, "/runs")) as Runs;
        return runs.map((run) => ({ ...run, usualMs: null }));
      };
      expect(await list(some)).toEqual(await list());
      expect(logged(info, "history.report_read")).toHaveLength(1);
    } finally {
      await some.close();
    }
  });

  test("still answers when Postgres can't be reached", async () => {
    expect(await load("?days=7", DOWN, "/runs")).toEqual(await load("?days=7", undefined, "/runs"));
    expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
  });
});

describe("The Usage page", () => {
  type Usage = {
    totals: { jobs: number };
    byRunner: unknown[];
    routed: { jobs: number; kept: { jobs: number } | null };
  };
  const usage = async (query: string, from?: { connectionString: string }) =>
    (await load(query, from, "/usage")) as Usage;

  test.each([
    "?days=7",
    "?days=30",
    "?days=7&workflow=CI",
    "?days=7&person=ada",
    "?days=7&agent=none&branch=main",
  ])("answers what D1 does for %j", async (query) => {
    const expected = await usage(query);
    expect(expected.totals.jobs).toBeGreaterThan(0);
    expect(expected.byRunner.length).toBeGreaterThan(1);
    expect(expected.routed.jobs).toBeGreaterThan(0);
    expect(await usage(query, history)).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("splits a window where prices changed the same", async () => {
    const book = { changes: [NOW - 5 * DAY_MS, NOW - 2 * DAY_MS] } as PriceBook;
    const { period } = pricePeriods(book, schema.jobTiming.completedAt, NOW - 7 * DAY_MS, NOW);
    const query = sql`select ${period} as period, count(*) as jobs from ${schema.jobTiming}
      group by 1 order by 1`;
    const { rows } = await withHistoryDb(history, (pg) => pg.execute(query));
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(await db.all(query));
  });

  test("reads single jobs from Postgres", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      const { totals, routed } = await usage("?days=7", some);
      expect(totals.jobs).toBeLessThan(4);
      expect(routed.kept?.jobs ?? 0).toBeLessThan(4);
    } finally {
      await some.close();
    }
  });

  test("reads from D1 while the newest picks haven't been copied", async () => {
    const some = await createTestHistory();
    try {
      await copy(some);
      await withHistoryDb(some, (pg) => pg.delete(historySchema.routeDecision));
      expect(await usage("?days=7", some)).toEqual(await usage("?days=7"));
      expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
    } finally {
      await some.close();
    }
  });

  test("still answers when Postgres can't be reached", async () => {
    expect(await usage("?days=7", DOWN)).toEqual(await usage("?days=7"));
    expect(logged(warn, "history.report_fell_back")).toHaveLength(1);
  });
});

describe("The Overview page", () => {
  type Overview = { totals: { jobs: number }; providers: unknown[]; jobs: unknown[] };
  const overview = async (query: string, from?: { connectionString: string }) =>
    (await load(query, from, "/overview")) as Overview;

  test.each([1, 7, 30])("answers what D1 does for %d days", async (days) => {
    // A bar a day from a midnight, or bars would start as the request is made.
    const query = `?days=${days}&origin=${TODAY - days * DAY_MS}`;
    const expected = await overview(query);
    expect(expected.totals.jobs).toBeGreaterThan(0);
    expect(expected.providers.length).toBeGreaterThan(1);
    expect(expected.jobs.length).toBeGreaterThan(1);
    expect(await overview(query, history)).toEqual(expected);
    expect(logged(info, "history.report_read")).toHaveLength(1);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("reads single jobs from Postgres", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      expect((await overview("?days=7", some)).totals.jobs).toBeLessThan(4);
    } finally {
      await some.close();
    }
  });
});

describe("Breakdowns", () => {
  type Breakdown = {
    from: number;
    to: number;
    total: { jobs: number; runs: number | null };
    rows: unknown[];
  };
  const breakdown = async (query: string, database?: { connectionString: string }) => {
    // The window ends as the request is made.
    const { from, to, ...rest } = (await load(query, database, "/usage/breakdown")) as Breakdown;
    expect(to - from).toBe(7 * DAY_MS);
    return rest;
  };

  // With the days saved in D1, only today's jobs would come from Postgres.
  beforeAll(() => db.delete(schema.jobReportDay));

  // Every cut whole, from the rollups where they hold it, and filtered, from single jobs alone.
  test.each(BREAKDOWN_BY.flatMap((by) => [`?days=7&by=${by}`, `?days=7&by=${by}&agent=none`]))(
    "answers what D1 does for %j",
    async (query) => {
      const expected = await breakdown(query);
      expect(expected.total.jobs).toBeGreaterThan(0);
      expect(expected.rows.length).toBeGreaterThan(0);
      expect(await breakdown(query, history)).toEqual(expected);
      expect(logged(info, "history.report_read")).toHaveLength(1);
      expect(logged(warn, "history.report_fell_back")).toEqual([]);
    },
  );

  test.each([
    "?days=7&by=person&perDay=1&utcOffset=-300",
    "?days=7&by=repository&perDay=1&utcOffset=330",
    "?days=7&by=runner&perDay=1&repo=acme/oss",
    "?days=7&by=trigger&repo=acme/app&workflow=CI&sort=cost",
    "?days=7&by=job&repo=acme/app&workflow=CI",
  ])("answers what D1 does for %j", async (query) => {
    const expected = await breakdown(query);
    expect(expected.total.jobs).toBeGreaterThan(0);
    expect(await breakdown(query, history)).toEqual(expected);
    expect(logged(warn, "history.report_fell_back")).toEqual([]);
  });

  test("refuses a cut it doesn't have, and anyone signed out", async () => {
    const bindings = { ...env, FLAGS_ALL_ON: "on", HISTORY: history } as unknown as Env;
    const status = async (path: string, as = "") => (await testing.call(bindings, path, as)).status;
    expect(await status("/usage/breakdown?by=color", cookie)).toBe(400);
    expect(await status("/usage/breakdown?by=person")).toBe(401);
    expect(await status("/overview?days=7")).toBe(401);
    expect(logged(info, "history.report_read")).toEqual([]);
  });

  test("reads single jobs from Postgres", async () => {
    const some = await createTestHistory();
    try {
      await copy(some, 3);
      for (const by of ["person", "provider", "job"])
        expect((await breakdown(`?days=7&by=${by}`, some)).total.jobs).toBeLessThan(4);
    } finally {
      await some.close();
    }
  });
});

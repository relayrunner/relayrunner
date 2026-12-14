import { beforeAll, describe, expect, test } from "vitest";
import type { OverviewReport } from "@relayrunner/api-types";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { build, monthStart } from "./overview.ts";
import { bucketQuantile, runTimeBucket, type RunTimeBuckets } from "./overview-rows.ts";
import { lastUtcDays, rollUpSignals } from "./signals.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), FLAGS_ALL_ON: "on" };
});

const MINUTE = 60_000;

describe("run-time buckets", () => {
  test("bucket each run time by its upper bound", () => {
    expect(runTimeBucket(10_000)).toBe("15");
    expect(runTimeBucket(15_000)).toBe("30");
    expect(runTimeBucket(5 * MINUTE)).toBe("420");
    expect(runTimeBucket(3 * 60 * MINUTE)).toBe("inf");
  });

  test("read percentiles across buckets", () => {
    const buckets: RunTimeBuckets = new Map([
      ["60", { jobs: 50, runMs: 50 * 50_000 }],
      ["600", { jobs: 50, runMs: 50 * 500_000 }],
    ]);
    // Half the jobs end in the 45-60s bucket.
    expect(bucketQuantile(buckets, 0.5)).toBe(60_000);
    // 95% falls 90% of the way across 420-600s.
    expect(bucketQuantile(buckets, 0.95)).toBe(582_000);
    expect(bucketQuantile(new Map(), 0.5)).toBeNull();
  });
});

describe("included allowances", () => {
  // Three days of one month; a $10 allowance on github.
  const start = Date.UTC(2026, 10, 1);
  const range = { start, end: start + 3 * DAY_MS, priorStart: start - 3 * DAY_MS };
  const dayStarts = [0, 1, 2].map((i) => start + i * DAY_MS);
  const row = (i: number, subject: string, cost: number) => ({
    day: start + i * DAY_MS,
    signal: "by-runner",
    repository: "",
    subject,
    count: 1,
    runMs: MINUTE,
    cost,
  });
  const signals = { days: 3, totals: { jobs: 0, minutes: 0, cost: 0 }, signals: [] };

  test("use each month's allowance up before counting spend", () => {
    const report = build(
      [row(0, "github", 6), row(1, "github", 6), row(2, "github", 6), row(2, "depot", 4)],
      new Map([["github", { usd: 10, minutes: 1250 }]]),
      range,
      dayStarts,
      signals,
    );
    expect(report.byDay.map((d) => [d.spend, d.covered])).toEqual([
      [0, 6],
      [2, 4],
      [10, 0],
    ]);
    expect(report.spend).toEqual({ total: 12, covered: 10, previous: null });
    expect(report.runners.find((r) => r.runner === "github")?.included).toEqual({
      usedUsd: 10,
      allowanceUsd: 10,
      minutes: 1250,
    });
  });

  test("start the month's count before the range", () => {
    const later = { ...range, start: start + DAY_MS, priorStart: start - DAY_MS };
    const report = build(
      [row(0, "github", 8), row(1, "github", 6)],
      new Map([["github", { usd: 10, minutes: 1250 }]]),
      later,
      [start + DAY_MS],
      signals,
    );
    expect(report.byDay).toMatchObject([{ spend: 4, covered: 2 }]);
  });

  test("month starts", () => {
    expect(monthStart(Date.UTC(2026, 11, 14, 18))).toBe(Date.UTC(2026, 11, 1));
  });
});

describe("GET /api/overview", () => {
  test("report job time, runner mix and spend from the rollup", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(
      env,
      signedIn,
      "Overview",
      "overview",
    );
    const installationId = 9700;
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: "overview-org",
      accountType: "Organization",
    });
    await db.insert(schema.githubRepository).values({
      id: 97_000,
      installationId,
      fullName: "acme/app",
      private: true,
      githubStateAt: new Date(),
    });
    await testing.useInstallation(env, workspace.id, installationId);
    const now = Date.now();
    // Today's jobs: 19 one-minute jobs and one 10-minute job, on GitHub.
    for (let i = 0; i < 20; i += 1) {
      const completedAt = Math.max(utcDay(now) + 1000, now - (i + 1) * MINUTE);
      const minutes = i === 0 ? 10 : 1;
      await db.insert(schema.jobTiming).values({
        id: 970_000 + i,
        installationId,
        repositoryId: 97_000,
        repositoryFullName: "acme/app",
        runId: 970_000 + i,
        runAttempt: 1,
        workflowName: "CI",
        name: "test",
        labels: ["ubuntu-latest"],
        conclusion: "success",
        runnerName: "runner",
        runnerGroupName: "GitHub Actions",
        queuedAt: new Date(completedAt - minutes * MINUTE),
        startedAt: new Date(completedAt - minutes * MINUTE),
        completedAt: new Date(completedAt),
      });
    }
    await rollUpSignals(db, installationId, now);

    const off = await testing.call({ ...env, FLAGS_ALL_ON: undefined }, "/overview", cookie);
    expect(off.status).toBe(404);
    const res = await testing.call(env, "/overview?days=7", cookie);
    expect(res.status).toBe(200);
    const report = (await res.json()) as OverviewReport;
    expect(report.days).toBe(7);
    expect(report.byDay).toHaveLength(7);
    expect(report.byDay.at(-1)).toMatchObject({ jobs: 20 });
    expect(report.jobTime.p50Ms).toBeGreaterThan(45_000);
    expect(report.jobTime.p50Ms).toBeLessThanOrEqual(90_000);
    expect(report.runners).toMatchObject([{ runner: "github", jobs: 20, share: 1 }]);
    expect(report.repositories).toMatchObject([{ repository: "acme/app" }]);
    // 29 minutes is well inside GitHub Free's 2,000.
    expect(report.spend.total).toBe(0);
    expect(report.spend.covered).toBeGreaterThan(0);
    expect(lastUtcDays(7, now).end).toBe(report.byDay.at(-1)!.day + DAY_MS);
  });
});

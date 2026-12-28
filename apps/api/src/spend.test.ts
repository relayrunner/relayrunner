import { beforeEach, expect, test } from "vitest";
import { createDb, type Db, schema } from "./db/index.ts";
import { COST_BASIS, USAGE_TYPE } from "./ingest/job-cost.ts";
import { readSpend, spendMonths } from "./spend.ts";
import * as testing from "./testing.ts";

const INSTALLATION = 7_200;
const now = new Date("2026-12-19T12:00:00Z");
let db: Db;
let ids = 0;

beforeEach(async () => {
  db = createDb((await testing.createTestEnv()).DB);
  await db.insert(schema.githubInstallation).values({
    id: INSTALLATION,
    accountId: 72_000,
    accountLogin: "spend",
    accountType: "Organization",
  });
});

const job = (at: string, usageType: number, provider: string, costMicros: number) => {
  ids += 1;
  const completedAt = Date.parse(at);
  return db.insert(schema.jobTiming).values({
    id: ids,
    installationId: INSTALLATION,
    repositoryId: 501,
    repositoryFullName: "acme/api",
    runId: ids,
    runAttempt: 1,
    name: "test",
    labels: ["x"],
    conclusion: "success",
    runnerName: "runner",
    startedAt: new Date(completedAt - 60_000),
    completedAt: new Date(completedAt),
    usageType,
    provider,
    costMicros,
    costBasis: COST_BASIS.estimated,
  });
};

test("the months offered: this one and the two before", () => {
  expect(spendMonths(now)).toEqual(["2026-12", "2026-11", "2026-10"]);
  expect(spendMonths(new Date("2027-01-05T00:00:00Z"))).toEqual(["2027-01", "2026-12", "2026-11"]);
});

test("a month's provider spend by usage method, from job_timing and cost_day together", async () => {
  await job("2026-12-03T10:00:00Z", USAGE_TYPE.credits, "mock", 40_000);
  await job("2026-12-04T10:00:00Z", USAGE_TYPE.credits, "mock", 10_000);
  await job("2026-12-04T11:00:00Z", USAGE_TYPE.subscription, "blacksmith", 25_000);
  // Not provider spend, or another month.
  await job("2026-12-04T12:00:00Z", USAGE_TYPE.github, "github", 99_000);
  await job("2026-11-30T23:59:00Z", USAGE_TYPE.credits, "mock", 77_000);
  await db.insert(schema.costDay).values({
    installationId: INSTALLATION,
    githubAccountId: 72_000,
    day: new Date("2026-12-01T00:00:00Z"),
    usageType: USAGE_TYPE.subscription,
    provider: "blacksmith",
    repositoryId: 501,
    jobs: 3,
    costMicros: 30_000,
    includedMicros: 0,
  });
  const spend = await readSpend(db, INSTALLATION, "2026-12", now);
  expect(spend.totals).toEqual({ balance: 50_000, byok: 0, subscription: 55_000 });
  expect(spend.rows).toEqual([
    { provider: "blacksmith", method: "subscription", jobs: 4, costMicros: 55_000 },
    { provider: "mock", method: "balance", jobs: 2, costMicros: 50_000 },
  ]);
  expect((await readSpend(db, INSTALLATION, "2026-11", now)).totals.balance).toBe(77_000);
});

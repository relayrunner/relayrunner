import { RAW_RETENTION_DAYS } from "@relayrunner/api-types";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import * as testing from "../testing.ts";
import { COST_BASIS, USAGE_TYPE } from "./job-cost.ts";
import { rollUpJobTimings } from "./job-timings.ts";

const DAY_MS = 86_400_000;
const now = Date.parse("2026-12-15T12:00:00Z");
// A day old enough to roll up, and noon on it.
const oldDay = Date.parse("2026-10-01T00:00:00Z");
const INSTALLATION = 7_100;
const ACCOUNT = 71_000;

let db: Db;
let ids = 0;

beforeEach(async () => {
  db = createDb((await testing.createTestEnv()).DB);
  await db.insert(schema.githubInstallation).values({
    id: INSTALLATION,
    accountId: ACCOUNT,
    accountLogin: "cost-days",
    accountType: "Organization",
  });
});

const job = (completedAt: number, cost: Partial<typeof schema.jobTiming.$inferInsert> = {}) => {
  ids += 1;
  return db.insert(schema.jobTiming).values({
    id: ids,
    installationId: INSTALLATION,
    repositoryId: 501,
    repositoryFullName: "acme/api",
    runId: ids,
    runAttempt: 1,
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    startedAt: new Date(completedAt - 60_000),
    completedAt: new Date(completedAt),
    usageType: USAGE_TYPE.github,
    provider: "github",
    costMicros: 8_000,
    costBasis: COST_BASIS.estimated,
    ...cost,
  });
};

const costDays = () => db.select().from(schema.costDay);

describe("cost_day", () => {
  test("a day's costs move to cost_day as job_timing rolls it up, and a late job adds to it", async () => {
    expect(now - oldDay).toBeGreaterThan(RAW_RETENTION_DAYS * DAY_MS);
    await job(oldDay + 3_600_000);
    await job(oldDay + 7_200_000, { costMicros: 2_000, includedMicros: 6_000 });
    await job(oldDay + 7_200_000, {
      usageType: USAGE_TYPE.machine,
      provider: "machine",
      costMicros: 0,
      costBasis: COST_BASIS.free,
    });
    // Finished before the cost columns existed: no cost, so not in cost_day.
    await job(oldDay + 7_200_000, { usageType: null, provider: null, costMicros: null });
    await rollUpJobTimings(db, now);

    expect(await db.select().from(schema.jobTiming)).toEqual([]);
    const github = {
      installationId: INSTALLATION,
      githubAccountId: ACCOUNT,
      day: new Date(oldDay),
      usageType: USAGE_TYPE.github,
      provider: "github",
      repositoryId: 501,
    };
    expect(await costDays()).toEqual(
      expect.arrayContaining([
        { ...github, jobs: 2, costMicros: 10_000, includedMicros: 6_000 },
        expect.objectContaining({ usageType: USAGE_TYPE.machine, jobs: 1, costMicros: 0 }),
      ]),
    );
    expect(await costDays()).toHaveLength(2);

    // A job whose `completed` reached us after its day was rolled up.
    await job(oldDay + 9_000_000, { costMicros: 500 });
    await rollUpJobTimings(db, now);
    const [row] = await db
      .select()
      .from(schema.costDay)
      .where(eq(schema.costDay.usageType, USAGE_TYPE.github));
    expect(row).toMatchObject({ jobs: 3, costMicros: 10_500 });
  });

  test("deleting an installation keeps its un-rolled costs in cost_day", async () => {
    const recent = now - 2 * DAY_MS;
    await job(recent);
    await job(recent + 60_000, { usageType: USAGE_TYPE.credits, provider: "mock", costMicros: 42 });
    await forgetInstallation({} as Env, db, INSTALLATION);

    expect(await db.select().from(schema.githubInstallation)).toEqual([]);
    expect(await db.select().from(schema.jobTiming)).toEqual([]);
    const day = new Date(recent - (recent % DAY_MS));
    expect(await costDays()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ day, usageType: USAGE_TYPE.github, jobs: 1, costMicros: 8_000 }),
        expect.objectContaining({ day, usageType: USAGE_TYPE.credits, provider: "mock", jobs: 1 }),
      ]),
    );
    expect((await costDays())[0]!.githubAccountId).toBe(ACCOUNT);
  });
});

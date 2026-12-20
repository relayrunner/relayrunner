import { twoVcpuMinute } from "@relayrunner/providers";
import { FREE_MINUTES } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import { LINUX_MINUTE_USD } from "../providers/minutes/actions-billing.ts";
import * as testing from "../testing.ts";
import { allocateIncluded, allowanceMicros, takesAllowance } from "./allowances.ts";
import { COST_BASIS, USAGE_TYPE } from "./job-cost.ts";

const INSTALLATION = 7_200;
const completedAt = new Date("2026-12-15T12:00:00Z");
const nextMonth = new Date("2027-01-01T00:30:00Z");

let db: Db;
let ids = 0;

beforeEach(async () => {
  db = createDb((await testing.createTestEnv()).DB);
  await db.insert(schema.githubInstallation).values({
    id: INSTALLATION,
    accountId: 72_000,
    accountLogin: "allowances",
    accountType: "Organization",
  });
});

const github = (plan: string) =>
  db.insert(schema.actionsBilling).values({
    installationId: INSTALLATION,
    plan,
    checkedAt: completedAt,
    readAt: completedAt,
  });

// A finished job with an estimated cost, split as recordJobTiming splits it.
async function finish(
  costMicros: number,
  {
    provider = "github",
    at = completedAt,
    ...cost
  }: Omit<Partial<typeof schema.jobTiming.$inferInsert>, "provider"> & {
    provider?: string;
    at?: Date;
  } = {},
) {
  ids += 1;
  await db.insert(schema.jobTiming).values({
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
    startedAt: new Date(at.getTime() - 60_000),
    completedAt: at,
    usageType: provider === "github" ? USAGE_TYPE.github : USAGE_TYPE.subscription,
    provider,
    costMicros,
    costBasis: COST_BASIS.estimated,
    ...cost,
  });
  const job = { jobId: ids, installationId: INSTALLATION, provider, completedAt: at };
  await allocateIncluded(db, job);
  return job;
}

const split = async (id: number) => {
  const [row] = await db
    .select({ cost: schema.jobTiming.costMicros, included: schema.jobTiming.includedMicros })
    .from(schema.jobTiming)
    .where(eq(schema.jobTiming.id, id));
  return row;
};

describe("allowanceMicros", () => {
  test("GitHub's plan quota at the Linux minute; unknown and enterprise plans are null", async () => {
    expect(await allowanceMicros(db, INSTALLATION, "github")).toBeNull();
    await github("free");
    expect(await allowanceMicros(db, INSTALLATION, "github")).toBe(
      Math.round(2000 * LINUX_MINUTE_USD * 1_000_000),
    );
    await db.update(schema.actionsBilling).set({ plan: "enterprise" });
    expect(await allowanceMicros(db, INSTALLATION, "github")).toBeNull();
  });

  test("free minutes at the 2-vCPU minute; Groundbox and other providers are null", async () => {
    expect(await allowanceMicros(db, INSTALLATION, "jog")).toBe(
      Math.round(FREE_MINUTES.jog * twoVcpuMinute("jog")! * 1_000_000),
    );
    expect(await allowanceMicros(db, INSTALLATION, "blacksmith")).toBeGreaterThan(0);
    expect(await allowanceMicros(db, INSTALLATION, "groundbox")).toBeNull();
    expect(await allowanceMicros(db, INSTALLATION, "depot")).toBeNull();
    expect(await allowanceMicros(db, INSTALLATION, "other")).toBeNull();
  });
});

describe("allocateIncluded", () => {
  test("jobs take what's left of the allowance, then pay list price", async () => {
    await github("free");
    const allowance = Math.round(2000 * LINUX_MINUTE_USD * 1_000_000); // 12,000,000
    const first = await finish(allowance - 1_000_000);
    const second = await finish(3_000_000);
    const third = await finish(500_000);
    expect(await split(first.jobId)).toEqual({ cost: 0, included: allowance - 1_000_000 });
    expect(await split(second.jobId)).toEqual({ cost: 2_000_000, included: 1_000_000 });
    expect(await split(third.jobId)).toEqual({ cost: 500_000, included: 0 });

    // A new month starts over.
    const january = await finish(500_000, { at: nextMonth });
    expect(await split(january.jobId)).toEqual({ cost: 0, included: 500_000 });

    const months = await db.select().from(schema.allowanceMonth);
    expect(months.map((m) => [m.month.toISOString(), m.grossMicros])).toEqual(
      expect.arrayContaining([
        ["2026-12-01T00:00:00.000Z", allowance - 1_000_000 + 3_000_000 + 500_000],
        ["2027-01-01T00:00:00.000Z", 500_000],
      ]),
    );
  });

  test("an unknown allowance covers nothing, but the month still counts", async () => {
    const job = await finish(4_000_000, { provider: "depot" });
    expect(await split(job.jobId)).toEqual({ cost: 4_000_000, included: 0 });
    const [month] = await db.select().from(schema.allowanceMonth);
    expect(month).toMatchObject({
      provider: "depot",
      grossMicros: 4_000_000,
      allowanceMicros: null,
    });
  });

  test("running it again changes nothing", async () => {
    await github("free");
    const job = await finish(1_000_000);
    await allocateIncluded(db, job);
    expect(await split(job.jobId)).toEqual({ cost: 0, included: 1_000_000 });
    const [month] = await db.select().from(schema.allowanceMonth);
    expect(month!.grossMicros).toBe(1_000_000);
  });

  test("leaves final, free and Credits costs alone", async () => {
    await github("free");
    const reported = await finish(1_000_000, {
      provider: "warpbuild",
      costBasis: COST_BASIS.reported,
    });
    const credits = await finish(1_000_000, { provider: "mock", usageType: USAGE_TYPE.credits });
    for (const job of [reported, credits])
      expect(await split(job.jobId)).toEqual({ cost: 1_000_000, included: null });
    expect(await db.select().from(schema.allowanceMonth)).toEqual([]);
  });
});

describe("takesAllowance", () => {
  const cost = (usageType: number, costBasis: number = COST_BASIS.estimated) => ({
    usageType,
    provider: "github",
    costMicros: 1_000,
    costBasis,
  });
  test("GitHub's standard runners and provider subscriptions; never larger runners", () => {
    const hosted = "GitHub Actions";
    expect(takesAllowance(cost(USAGE_TYPE.github), ["ubuntu-latest"], hosted)).toBe(true);
    expect(takesAllowance(cost(USAGE_TYPE.github), ["macos-15-large"], hosted)).toBe(false);
    expect(takesAllowance(cost(USAGE_TYPE.github), ["ubuntu-24.04-16core"], hosted)).toBe(false);
    expect(takesAllowance(cost(USAGE_TYPE.subscription), ["jog-2vcpu"], null)).toBe(true);
    expect(takesAllowance(cost(USAGE_TYPE.credits), ["x"], null)).toBe(false);
    expect(
      takesAllowance(cost(USAGE_TYPE.subscription, COST_BASIS.reported), ["jog-2vcpu"], null),
    ).toBe(false);
  });
});

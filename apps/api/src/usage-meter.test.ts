import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { UsageCount } from "./routing/usage-limits.ts";
import { recordUsageMonth, usageMeter, usageMonthHour } from "./usage-meter.ts";
import * as testing from "./testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const now = Date.UTC(2030, 4, 1, 12);
const lastMonth = Date.UTC(2030, 3, 20, 12);

/** The env with a Router whose relay count is `count`. */
const withCount = (count: UsageCount | null) =>
  ({ ...env, ROUTER: { getByName: () => ({ usage: async () => count }) } }) as unknown as Env;

let repositoryId = 0;

async function seed(slug: string) {
  repositoryId += 1;
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, slug, slug);
  const db = createDb(env.DB);
  const decision = (runId: number, runner: string | null, at: number) => ({
    workspaceId: workspace.id,
    repositoryId,
    runId,
    runAttempt: 1,
    pickJobId: String(runId),
    step: runner ? "github" : null,
    runner,
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    createdAt: new Date(at),
  });
  await db
    .insert(schema.routeDecision)
    .values([
      decision(1, "ubuntu-latest", now - 3_600_000),
      decision(2, "ubuntu-latest", now - 3_600_000),
      decision(3, null, now - 3_600_000),
      decision(4, "ubuntu-latest", lastMonth),
    ]);
  await db.insert(schema.jobCount).values([
    {
      installationId: workspace.installationId,
      hour: new Date(now - 3_600_000),
      success: 7,
      failed: 1,
    },
    { installationId: workspace.installationId, hour: new Date(lastMonth), success: 40 },
  ]);
  return { workspace, db };
}

const count: UsageCount = {
  minute: 0,
  minuteCount: 1,
  day: "2030-05-01",
  dayCount: 3,
  month: "2030-05",
  monthCount: 3,
  lastMonth: { month: "2030-04", count: 25 },
};

describe("usageMeter", () => {
  test("counts this month's relays, routed jobs and stored jobs", async () => {
    const { workspace, db } = await seed("meter-live");
    expect(await usageMeter(withCount(count), db, workspace, now)).toEqual({
      month: "2030-05",
      relays: 3,
      relaysToday: 3,
      routedJobs: 2,
      storedJobs: 8,
    });
  });

  test("reads no relays from a count the Router last moved in an earlier month", async () => {
    const { workspace, db } = await seed("meter-stale");
    const stale = { ...count, day: "2030-03-31", month: "2030-03", lastMonth: undefined };
    expect(await usageMeter(withCount(stale), db, workspace, now)).toMatchObject({
      relays: 0,
      relaysToday: 0,
    });
  });
});

describe("recordUsageMonth", () => {
  test("on the 1st, saves the month so far and the month before's totals", async () => {
    const { workspace, db } = await seed("meter-record");
    await recordUsageMonth(withCount(count), db, workspace.installationId, now);
    const rows = await db
      .select({
        month: schema.workspaceUsageMonth.month,
        relays: schema.workspaceUsageMonth.relays,
        routedJobs: schema.workspaceUsageMonth.routedJobs,
        storedJobs: schema.workspaceUsageMonth.storedJobs,
      })
      .from(schema.workspaceUsageMonth)
      .where(eq(schema.workspaceUsageMonth.workspaceId, workspace.id))
      .orderBy(schema.workspaceUsageMonth.month);
    expect(rows).toEqual([
      { month: "2030-04", relays: 25, routedJobs: 1, storedJobs: 40 },
      { month: "2030-05", relays: 3, routedJobs: 2, storedJobs: 8 },
    ]);
  });

  test("saves nothing for a workspace that used nothing", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "meter-idle", "meter-idle");
    const db = createDb(env.DB);
    await recordUsageMonth(withCount(null), db, workspace.installationId, now + 86_400_000);
    const rows = await db.select().from(schema.workspaceUsageMonth);
    expect(rows.filter((row) => row.workspaceId === workspace.id)).toEqual([]);
  });

  test("runs at one hour of the day per installation", () => {
    const hours = Array.from({ length: 24 }, (_, h) => usageMonthHour(7, Date.UTC(2030, 4, 2, h)));
    expect(hours.filter(Boolean)).toHaveLength(1);
  });
});

describe("GET /api/usage/plan", () => {
  test("answers the plan, the limits it counts against and this month's meter", async () => {
    const { cookie } = await testing.signIn(env);
    await testing.createWorkspace(env, cookie, "meter-route", "meter-route");
    const res = await testing.call(withCount(null), "/usage/plan", cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      plan: "free",
      endsAt: null,
      ownLimits: false,
      limits: { relaysPerMinute: 600, relaysPerDay: 10_000, jobsPerMonth: null },
      meter: { relays: 0, routedJobs: 0, storedJobs: 0 },
    });
  });
});

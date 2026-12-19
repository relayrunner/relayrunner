import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { type ProductEvent } from "../operator/product-events.ts";
import { sendRoutedUsage } from "../operator/routed-usage-events.ts";
import { jobRoutingPick } from "../reports/routed-jobs.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import * as testing from "../testing.ts";
import { recordJobTiming } from "./job-timings.ts";
import {
  compactRoutedUsage,
  rebuildRoutedUsage,
  refreshRoutedUsage,
  ROUTED_USAGE_HOURLY_DAYS,
} from "./routed-usage.ts";

let env: Env;
let ids = 880_000;
let repos = 8_800;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `usage-${crypto.randomUUID().slice(0, 8)}`;
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

type Decision = typeof schema.routeDecision.$inferInsert;

function pick(workspaceId: string, repo: number, runId: number, row: Partial<Decision> = {}) {
  return {
    workspaceId,
    repositoryId: repo,
    runId,
    runAttempt: 1,
    pickJobId: `pick-${runId}-${row.runner ?? ""}`,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    ...row,
  } satisfies Decision;
}

interface Job {
  runId: number;
  labels: string[];
  minutes?: number;
  completedAt: number;
  conclusion?: string;
  waitMs?: number;
}

async function finish(db: Db, installationId: number, repo: number, job: Job) {
  ids += 1;
  const startedAt = job.completedAt - (job.minutes ?? 2) * 60_000 + 1_000;
  await recordJobTiming(
    db,
    {
      event: "workflow_job",
      deliveryId: `usage-${ids}`,
      action: "completed",
      installationId,
      receivedAt: new Date().toISOString(),
      repository: { id: repo, fullName: "acme/app" },
      job: {
        id: ids,
        runId: job.runId,
        runAttempt: 1,
        name: "test",
        workflowName: "CI",
        status: "completed",
        conclusion: job.conclusion ?? "success",
        labels: job.labels,
        headBranch: "main",
        headSha: "abc",
        runnerName: "runner",
        runnerGroupName: "Default",
        createdAt: new Date(startedAt - (job.waitMs ?? 5_000)).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(job.completedAt).toISOString(),
      },
    },
    await findInstallationAndWorkspace(db, installationId),
  );
}

const rowsFor = (db: Db, installationId: number) =>
  db.query.routedUsageHour.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
    orderBy: (t, { asc }) => [asc(t.step), asc(t.vcpus), asc(t.hour)],
  });

describe("routed usage", () => {
  test("rolls routed jobs up per hour, step and runner size", async () => {
    const ws = await workspace();
    const repo = (repos += 1);
    const db = createDb(env.DB);
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
    await db
      .insert(schema.routeDecision)
      .values([
        pick(ws.id, repo, 1),
        pick(ws.id, repo, 2, { step: "github", runner: "ubuntu-latest" }),
        pick(ws.id, repo, 3, { step: "blacksmith", runner: "blacksmith-4vcpu-ubuntu-2404" }),
        pick(ws.id, repo, 4, { step: null, runner: null }),
      ]);
    const at = hour + 10 * 60_000;
    for (const job of [
      // The pick itself, and a job that named its own runner: not routed.
      { runId: 1, labels: ["relayrunner"], completedAt: at },
      { runId: 1, labels: ["self-hosted"], completedAt: at },
      { runId: 1, labels: ["rr-abc"], minutes: 3, completedAt: at, waitMs: 30_000 },
      { runId: 1, labels: ["rr-abc"], minutes: 1, completedAt: at, conclusion: "failure" },
      { runId: 2, labels: ["ubuntu-latest"], minutes: 5, completedAt: at, conclusion: "cancelled" },
      { runId: 3, labels: ["blacksmith-4vcpu-ubuntu-2404"], minutes: 2, completedAt: at },
      // Nothing fit.
      { runId: 4, labels: ["ubuntu-latest"], completedAt: at },
    ])
      await finish(db, ws.installationId, repo, job);

    await refreshRoutedUsage(db, hour + 3 * HOUR_MS);
    const rows = await rowsFor(db, ws.installationId);
    expect(rows).toMatchObject([
      {
        step: "blacksmith",
        platform: "linux",
        vcpus: 4,
        hour: new Date(hour),
        jobs: 1,
        succeeded: 1,
        roundedMinutes: 2,
      },
      { step: "github", platform: "linux", vcpus: 2, jobs: 1, cancelled: 1, roundedMinutes: 5 },
      {
        step: "machine",
        platform: "other",
        vcpus: 0,
        jobs: 2,
        succeeded: 1,
        failed: 1,
        roundedMinutes: 4,
        waitedJobs: 2,
        waitMs: 35_000,
      },
    ]);
    expect(rows.every((row) => row.sentAt === null)).toBe(true);

    // A rebuild with nothing new changes nothing; one with a row gone deletes it.
    await rebuildRoutedUsage(db, hour, hour + HOUR_MS);
    expect(await rowsFor(db, ws.installationId)).toEqual(rows);
    await db.run(sql`delete from job_timing where installation_id = ${ws.installationId}
      and labels like '%blacksmith%'`);
    await rebuildRoutedUsage(db, hour, hour + HOUR_MS);
    expect((await rowsFor(db, ws.installationId)).map((row) => row.step)).toEqual([
      "github",
      "machine",
    ]);
  });

  test("reads each job's pick by key, job_timing first", async () => {
    const db = createDb(env.DB);
    const t = schema.jobTiming;
    const plan = await db.all<{ detail: string }>(sql`explain query plan
      select count(*) from ${t} cross join route_decision as rd on rd.id = ${jobRoutingPick}
      where ${t.completedAt} >= 0 and ${t.completedAt} < 1`);
    const details = plan.map((row) => row.detail);
    expect(details[0]).toMatch(/job_timing USING INDEX job_timing_completed_idx/);
    expect(details.some((d) => /rd USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
  });

  test("moves days past the hourly window to routed_usage_day", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const old = utcDay(now) - (ROUTED_USAGE_HOURLY_DAYS + 2) * DAY_MS;
    const row = {
      installationId: ws.installationId,
      step: "github",
      platform: "linux",
      vcpus: 2,
      jobs: 3,
      roundedMinutes: 7,
    };
    await db.insert(schema.routedUsageHour).values([
      { ...row, hour: new Date(old + HOUR_MS) },
      { ...row, hour: new Date(old + 5 * HOUR_MS) },
    ]);
    // Everything else in this file is recent, so the oldest day is this one.
    expect(await compactRoutedUsage(db, now)).toBe(old);
    const days = await db.query.routedUsageDay.findMany({
      where: (t, { eq }) => eq(t.installationId, ws.installationId),
    });
    expect(days).toMatchObject([{ ...row, day: new Date(old), jobs: 6, roundedMinutes: 14 }]);
    expect(await rowsFor(db, ws.installationId)).toEqual([]);
    expect(await compactRoutedUsage(db, now)).toBeNull();
  });

  test("sends settled hours to PostHog once", async () => {
    const ws = await workspace();
    const db = createDb(env.DB);
    const now = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 5 * 60_000;
    const row = { installationId: ws.installationId, step: "machine", platform: "other", vcpus: 0 };
    await db.insert(schema.routedUsageHour).values([
      {
        ...row,
        hour: new Date(now - 10 * HOUR_MS),
        jobs: 4,
        runMs: 500_000,
        roundedMinutes: 9,
        costMicros: 1_500,
      },
      // Still inside the hourly rebuild: waits.
      { ...row, hour: new Date(now - HOUR_MS), jobs: 1, roundedMinutes: 1 },
    ]);
    const sent: ProductEvent[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      sent.push(...(JSON.parse(init.body as string) as { batch: ProductEvent[] }).batch);
      return new Response("{}");
    }) as typeof fetch;

    expect(
      await sendRoutedUsage({ ...env, POSTHOG_TOKEN: undefined }, new Date(now), fetcher),
    ).toBe(0);
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), fetcher);
    const ours = sent.filter((event) => event.distinct_id === `workspace:${ws.id}`);
    expect(ours).toEqual([
      {
        event: "routed_usage",
        uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-/),
        distinct_id: `workspace:${ws.id}`,
        timestamp: new Date(now - 10 * HOUR_MS).toISOString(),
        properties: expect.objectContaining({
          $groups: { workspace: ws.id },
          step: "machine",
          jobs: 4,
          minutes: 8.33,
          rounded_minutes: 9,
          cost_usd: 0.0015,
        }),
      },
    ]);
    const rows = await rowsFor(db, ws.installationId);
    expect(rows.map((r) => r.sentAt !== null)).toEqual([true, false]);

    sent.length = 0;
    await sendRoutedUsage({ ...env, POSTHOG_TOKEN: "phc_test" }, new Date(now), fetcher);
    expect(sent.filter((event) => event.distinct_id === `workspace:${ws.id}`)).toEqual([]);
  });
});

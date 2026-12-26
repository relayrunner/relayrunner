import type { RoutedTotals } from "@relayrunner/api-types";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { runJobRollup } from "../ingest/job-rollup.ts";
import { recordJobTiming, rollUpJobTimings } from "../ingest/job-timings.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import * as testing from "../testing.ts";
import { lastDays, withPrior } from "./report-window.ts";
import { routedTotals } from "./routed-jobs.ts";

const REPO = 901;

let env: Env;
let ids = 990_000;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `routed-${crypto.randomUUID().slice(0, 8)}`;
  return testing.createWorkspace(env, cookie, slug, slug);
}

type Decision = typeof schema.routeDecision.$inferInsert;

function pick(workspaceId: string, runId: number, row: Partial<Decision> = {}): Decision {
  return {
    workspaceId,
    repositoryId: REPO,
    runId,
    runAttempt: 1,
    pickJobId: `pick-${runId}-${row.runAttempt ?? 1}-${row.runner ?? ""}`,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    ...row,
  };
}

interface Job {
  runId: number;
  runAttempt?: number;
  labels: string[];
  minutes?: number;
  completedAt?: number;
  runnerName?: string | null;
}

/** Delivers a job's `completed` webhook, as the queue does. */
async function finish(db: Db, installationId: number, job: Job) {
  ids += 1;
  const completedAt = job.completedAt ?? Date.now() - 3_600_000;
  const startedAt = completedAt - (job.minutes ?? 2) * 60_000 + 1_000;
  await recordJobTiming(
    db,
    {
      event: "workflow_job",
      deliveryId: `routed-${ids}`,
      action: "completed",
      installationId,
      receivedAt: new Date().toISOString(),
      repository: { id: REPO, fullName: "acme/app" },
      job: {
        id: ids,
        runId: job.runId,
        runAttempt: job.runAttempt ?? 1,
        name: "test",
        workflowName: "CI",
        status: "completed",
        conclusion: "success",
        labels: job.labels,
        headBranch: "main",
        headSha: "abc",
        runnerName: job.runnerName === undefined ? "runner" : job.runnerName,
        runnerGroupName: "Default",
        createdAt: new Date(startedAt - 5_000).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(completedAt).toISOString(),
      },
    },
    await findInstallationAndWorkspace(db, installationId),
  );
}

describe("routed jobs", () => {
  test("counts the jobs a pick routed, re-runs included", async () => {
    const { workspace: ws, cookie } = await workspace();
    const db = createDb(env.DB);
    await db.insert(schema.routeDecision).values([
      pick(ws.id, 1),
      pick(ws.id, 2, { step: "github", runner: "ubuntu-latest" }),
      // Attempt 2 of run 3 picked again and went elsewhere.
      pick(ws.id, 3),
      pick(ws.id, 3, { runAttempt: 2, step: "blacksmith", runner: "blacksmith-2vcpu" }),
      // Nothing fit.
      pick(ws.id, 4, { step: null, runner: null }),
    ]);
    const jobs: Job[] = [
      // The pick itself: not counted.
      { runId: 1, labels: ["relayrunner"] },
      { runId: 1, labels: ["RR-abc"], minutes: 3 },
      // Named its own runner in a routed run.
      { runId: 1, labels: ["self-hosted"] },
      { runId: 2, labels: ["ubuntu-latest"] },
      // "Re-run failed jobs": attempt 2 has no pick of its own, so attempt 1's routed it.
      { runId: 1, runAttempt: 2, labels: ["rr-abc"] },
      // Attempt 2 has its own pick, so attempt 1's no longer counts.
      { runId: 3, runAttempt: 2, labels: ["rr-abc"] },
      { runId: 3, runAttempt: 2, labels: ["blacksmith-2vcpu"] },
      { runId: 4, labels: ["ubuntu-latest"] },
      // No runner ever took it.
      { runId: 1, labels: ["rr-abc"], runnerName: null },
    ];
    for (const job of jobs) await finish(db, ws.installationId, job);

    const res = await testing.call(env, "/usage?days=7", cookie);
    expect(res.status).toBe(200);
    const { routed } = (await res.json()) as { routed: RoutedTotals };
    expect(routed).toMatchObject({ jobs: 4, minutes: 9, prior: { jobs: 0, minutes: 0 } });
    expect(routed.kept).toMatchObject({ jobs: 4, minutes: 9 });

    // Once the day leaves job_timing, routed_job_day holds it and the totals stay the same.
    await rollUpJobTimings(db, Date.now() + (RAW_RETENTION_DAYS + 2) * DAY_MS);
    const days = await db.query.routedJobDay.findMany({
      where: (t, { eq }) => eq(t.installationId, ws.installationId),
    });
    expect(days).toEqual([
      {
        installationId: ws.installationId,
        day: new Date(utcDay(Date.now() - 3_600_000)),
        jobs: 4,
        billedMinutes: 9,
      },
    ]);
    const after = await routedTotals(db, ws, withPrior(lastDays(7)));
    expect(after).toMatchObject({ jobs: 4, minutes: 9, kept: { jobs: 4, minutes: 9 } });
  });

  test("reads days past the raw retention from routed_job_day", async () => {
    const { workspace: ws } = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const old = utcDay(now - 80 * DAY_MS);
    await db.insert(schema.routedJobDay).values([
      { installationId: ws.installationId, day: new Date(old), jobs: 40, billedMinutes: 120 },
      // Before the window: in what's kept, not the window.
      {
        installationId: ws.installationId,
        day: new Date(old - 30 * DAY_MS),
        jobs: 5,
        billedMinutes: 5,
      },
    ]);
    await db.insert(schema.routeDecision).values(pick(ws.id, 50));
    await finish(db, ws.installationId, { runId: 50, labels: ["rr-abc"] });

    const window = withPrior({ from: now - 90 * DAY_MS, to: now });
    const totals = await routedTotals(db, ws, window, { now });
    expect(totals).toMatchObject({ jobs: 41, minutes: 122 });
    // The 90 days before reach past the first kept day.
    expect(totals.prior).toBeNull();
    expect(totals.kept).toEqual({
      since: old - 30 * DAY_MS,
      jobs: 46,
      minutes: 127,
    });
    // Filters read single jobs only.
    const filtered = await routedTotals(db, ws, window, { filters: { workflow: "CI" }, now });
    expect(filtered).toMatchObject({ jobs: 1, minutes: 2, kept: null });
  });

  test("the job rollup's hours give the same totals, and no job is counted twice", async () => {
    const { workspace: ws } = await workspace();
    const db = createDb(env.DB);
    const { installationId } = ws;
    const now = utcDay(Date.now()) + 12 * HOUR_MS + 30 * 60_000;
    await db.insert(schema.routeDecision).values([60, 61, 62, 63].map((run) => pick(ws.id, run)));
    const labels = ["rr-abc"];
    // Two days ago, nine days ago (the window before), and a job no pick routed.
    await finish(db, installationId, { runId: 60, labels, completedAt: now - 2 * DAY_MS });
    await finish(db, installationId, { runId: 61, labels, completedAt: now - 9 * DAY_MS });
    await finish(db, installationId, {
      runId: 60,
      labels: ["ubuntu-latest"],
      completedAt: now - 2 * DAY_MS,
    });
    const read = (at = now) => routedTotals(db, ws, withPrior(lastDays(7, at)), { now: at });
    const expected = { jobs: 1, minutes: 2, prior: { jobs: 1, minutes: 2 }, kept: { jobs: 2 } };
    expect(await read()).toMatchObject(expected);
    while (await runJobRollup(db, installationId, now));
    expect(await read()).toMatchObject(expected);

    // Finished since the rollup last ran.
    await finish(db, installationId, { runId: 62, labels, completedAt: now - 60_000 });
    expect(await read()).toMatchObject({ jobs: 2, minutes: 4, kept: { jobs: 3 } });
    // A late job in a day already built marks it dirty: read from job_timing until it's rebuilt.
    await finish(db, installationId, { runId: 63, labels, completedAt: now - 3 * DAY_MS });
    const totals = await read();
    expect(totals).toMatchObject({ jobs: 3, minutes: 6, kept: { jobs: 4, minutes: 8 } });
    await runJobRollup(db, installationId, now);
    expect(await read()).toEqual(totals);

    // The days leave job_timing for routed_job_day, while the rollup's hours stay.
    const later = now + (RAW_RETENTION_DAYS + 2) * DAY_MS;
    await rollUpJobTimings(db, later);
    expect(await read(later)).toMatchObject({ jobs: 0, kept: { jobs: 4, minutes: 8 } });
  });

  test("counts to the millisecond where a window starts or ends inside an hour", async () => {
    const { workspace: ws } = await workspace();
    const db = createDb(env.DB);
    const { installationId } = ws;
    const labels = ["rr-abc"];
    const today = utcDay(Date.now());
    const now = today + 12 * HOUR_MS + 45 * 60_000;
    // This calendar day so far against the same stretch of one four days back, both ending 12:45.
    const window = withPrior({ from: today, to: now }, today - 4 * DAY_MS);
    const from = window.prior.from;
    const at = [
      from + 12 * HOUR_MS + 40 * 60_000, // in the prior window's last, partial hour
      from + 12 * HOUR_MS + 50 * 60_000, // just after it
      from - 1, // just before it
      from,
    ];
    await db.insert(schema.routeDecision).values(at.map((_, i) => pick(ws.id, 70 + i)));
    for (const [i, completedAt] of at.entries())
      await finish(db, installationId, { runId: 70 + i, labels, completedAt });
    const read = () => routedTotals(db, ws, window, { now });
    const raw = await read();
    expect(raw).toMatchObject({ jobs: 0, prior: { jobs: 2, minutes: 4 }, kept: { jobs: 4 } });
    while (await runJobRollup(db, installationId, now));
    expect(await read()).toEqual(raw);

    // Recorded after its hour was built, too recent for the rollup to mark dirty.
    await db.insert(schema.routeDecision).values(pick(ws.id, 80));
    await finish(db, installationId, { runId: 80, labels, completedAt: today + 11.5 * HOUR_MS });
    expect(await read()).toMatchObject({ jobs: 1, minutes: 2, kept: { jobs: 5 } });
  });
});

import { beforeAll, describe, expect, test } from "vitest";
import { createDb, createReplicaDb, type Db, schema } from "../db/index.ts";
import { resetDays } from "../providers/minutes/reset-days.ts";
import { ACCOUNT_MONTH_UNIT } from "../providers/connections/billing/types.ts";
import type { Env } from "../env.ts";
import { failedStep, recordJobTiming } from "./job-timings.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import {
  hostedRunner,
  rebuildRunnerWaits,
  runnerWaitsDay,
  waitBucket,
  waitKey,
} from "./runner-waits.ts";

// runner_wait_day's key for a job's labels, or null when it isn't a hosted runner.
function waitRunner(labels: string[], runnerGroupName: string | null) {
  const runner = hostedRunner(labels, runnerGroupName);
  return runner && waitKey(runner);
}
import {
  accountSpend,
  monthOf,
  resetProviderSpend,
  setReportedDay,
  setResetDay,
  freeMinuteUsd,
  workspaceSpendTotals,
  workspaceSpend,
} from "../providers/prices/provider-spend.ts";
import { BASE_BOOK, listRate } from "@relayrunner/providers";
import * as testing from "../testing.ts";

/** Records a job's timing after reading its installation, like the webhook queue does. */
async function recordTiming(db: Db, message: Parameters<typeof recordJobTiming>[1]) {
  return recordJobTiming(
    db,
    message,
    await findInstallationAndWorkspace(db, message.installationId!),
  );
}

const DAY_MS = 86_400_000;

let env: Env;
let jobIds = 0;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `waits-${crypto.randomUUID().slice(0, 8)}`;
  return (await testing.createWorkspace(env, cookie, slug, slug)).workspace;
}

type Job = {
  labels?: string[];
  runnerGroupName?: string | null;
  runnerName?: string | null;
  waitMs?: number;
  completedAt?: number;
  conclusion?: string;
  ranSteps?: boolean | null;
  id?: number;
};

async function deliver(installationId: number, job: Job = {}) {
  const id = job.id ?? (jobIds += 1);
  const completedAt = job.completedAt ?? Date.now();
  const startedAt = completedAt - 30_000;
  await recordTiming(createDb(env.DB), {
    event: "workflow_job",
    deliveryId: `wait-${id}`,
    action: "completed",
    installationId,
    receivedAt: new Date().toISOString(),
    repository: { id: installationId * 10, fullName: "acme/app" },
    job: {
      id,
      runId: id,
      runAttempt: 1,
      name: "test",
      workflowName: "CI",
      status: "completed",
      conclusion: job.conclusion ?? "success",
      labels: job.labels ?? ["ubuntu-latest"],
      headBranch: "main",
      headSha: "abc",
      runnerName: job.runnerName === undefined ? "runner" : job.runnerName,
      runnerGroupName: job.runnerGroupName === undefined ? "GitHub Actions" : job.runnerGroupName,
      createdAt: new Date(startedAt - (job.waitMs ?? 5_000)).toISOString(),
      startedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      ranSteps: job.ranSteps ?? true,
      steps: [],
    },
  });
  return id;
}

function waitsFor(installationId: number) {
  return createDb(env.DB).query.runnerWaitDay.findMany({
    where: (t, { eq }) => eq(t.installationId, installationId),
    orderBy: (t, { asc }) => [asc(t.provider), asc(t.platform), asc(t.vcpus)],
  });
}

describe("runner waits", () => {
  test("keys a runner by provider, platform and vCPUs, never its label", () => {
    expect(waitRunner(["ubuntu-latest"], "GitHub Actions")).toEqual({
      provider: "github",
      platform: "linux",
      vcpus: 2,
    });
    expect(waitRunner(["windows-11-arm"], "GitHub Actions")).toMatchObject({
      platform: "windows-arm",
    });
    expect(waitRunner(["macos-latest"], "GitHub Actions")).toMatchObject({ platform: "macos" });
    expect(waitRunner(["blacksmith-4vcpu-ubuntu-2404-arm"], null)).toEqual({
      provider: "blacksmith",
      platform: "arm",
      vcpus: 4,
    });
    expect(waitRunner(["depot-ubuntu-24.04-8"], null)).toEqual({
      provider: "depot",
      platform: "linux",
      vcpus: 8,
    });
    // A larger runner's name is someone's own, so it says nothing about the platform.
    expect(waitRunner(["acme-windows-big"], "GitHub Actions")).toMatchObject({
      provider: "github",
      platform: "other",
    });
    // Runners people host themselves aren't counted.
    expect(waitRunner(["self-hosted", "linux"], "Default")).toBeNull();
    expect(waitRunner(["my-custom-label"], null)).toBeNull();
  });

  test("buckets a wait under the first limit it's below", () => {
    expect(waitBucket(0)).toBe("under10s");
    expect(waitBucket(10_000)).toBe("under30s");
    expect(waitBucket(59_999)).toBe("under1m");
    expect(waitBucket(60 * 60_000)).toBe("over15m");
  });

  test("rebuilds one of the last three days per 15-minute run, off the hour", () => {
    const at = (time: string) => {
      const day = runnerWaitsDay(new Date(`2026-12-22T${time}Z`));
      return day && new Date(day).toISOString().slice(0, 10);
    };
    expect(
      ["01:00", "01:15", "01:30", "01:45", "02:00", "02:15"].map((t) => at(`${t}:00`)),
    ).toEqual([null, "2026-12-21", "2026-12-20", "2026-12-19", null, null]);
  });

  test("counts each finished hosted job in its day and wait bucket, once a day", async () => {
    const { installationId } = await workspace();
    const day = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS;
    const id = await deliver(installationId, { waitMs: 4_000, completedAt: day + 60_000 });
    // A redelivered `completed` changes nothing.
    await deliver(installationId, { id, waitMs: 4_000, completedAt: day + 60_000 });
    // The day's last job, read in another hour than the first, lands in the same row.
    await deliver(installationId, { waitMs: 90_000, completedAt: day + DAY_MS - 1 });
    await deliver(installationId, {
      waitMs: 20_000,
      completedAt: day + 180_000,
      conclusion: "failure",
      ranSteps: false,
    });
    await deliver(installationId, {
      labels: ["blacksmith-2vcpu-ubuntu-2404"],
      runnerGroupName: null,
      waitMs: 2_000,
      completedAt: day,
    });
    // Not counted: the days either side, no runner took it, and a self-hosted runner.
    await deliver(installationId, { completedAt: day - 1 });
    await deliver(installationId, { completedAt: day + DAY_MS });
    await deliver(installationId, { runnerName: null, completedAt: day });
    await deliver(installationId, {
      labels: ["self-hosted"],
      runnerGroupName: "Default",
      completedAt: day,
    });

    // Nothing until a rebuild; a second one changes nothing.
    expect(await waitsFor(installationId)).toEqual([]);
    await rebuildRunnerWaits(createReplicaDb(env.DB), day);
    await rebuildRunnerWaits(createReplicaDb(env.DB), day);
    const rows = await waitsFor(installationId);
    expect(rows).toMatchObject([
      { provider: "blacksmith", platform: "linux", vcpus: 2, jobs: 1, under10s: 1 },
      {
        day: new Date(day),
        provider: "github",
        platform: "linux",
        vcpus: 2,
        jobs: 3,
        waitMs: 114_000,
        under10s: 1,
        under30s: 1,
        under2m: 1,
        runnerFailures: 1,
      },
    ]);
  });

  test("names the first failed step", () => {
    expect(
      failedStep([
        { name: "Set up job", number: 1, conclusion: "success" },
        { name: "Run tests", number: 3, conclusion: "failure" },
        { name: "Lint", number: 4, conclusion: "failure" },
      ]),
    ).toBe("3. Run tests");
    expect(failedStep([{ name: "Build", number: 2, conclusion: "success" }])).toBeNull();
  });

  test("adds each finished priced provider job to its account's month, at list price", async () => {
    const { installationId } = await workspace();
    const label = "blacksmith-4vcpu-ubuntu-2404";
    // 30 seconds each: billed a whole minute.
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    // GitHub-hosted isn't counted: its minutes have their own limit.
    await deliver(installationId);
    const rate = listRate(BASE_BOOK, "blacksmith", label)!;
    const spend = await accountSpend(createDb(env.DB), installationId, "blacksmith");
    expect(spend.spentUsd).toBeCloseTo(2 * rate, 6);
    expect(spend.account).not.toBe("");
    expect((await accountSpend(createDb(env.DB), installationId, "depot")).spentUsd).toBe(0);
    // The Router's spend bars: every provider with spend this month, and none without.
    const { spend: all } = await workspaceSpend(createDb(env.DB), installationId, {});
    expect(Object.keys(all)).toEqual(["blacksmith"]);
    expect(all.blacksmith).toBeCloseTo(2 * rate, 6);
    expect(monthOf(Date.UTC(2026, 10, 14, 23)).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  test("a monthly limit counts a connected provider's bill for the account when it's more", async () => {
    const db = createDb(env.DB);
    const { id: workspaceId, installationId } = await workspace();
    const label = "ubicloud-standard-2";
    const rate = listRate(BASE_BOOK, "ubicloud", label)!;
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    expect((await accountSpend(db, installationId, "ubicloud")).spentUsd).toBeCloseTo(rate, 6);
    const billed = (day: Date, costUsd: number) =>
      db.insert(schema.providerDailyUsage).values({
        workspaceId,
        provider: "ubicloud",
        day,
        unit: ACCOUNT_MONTH_UNIT,
        quantity: 1000,
        costUsd,
        syncedAt: new Date(),
      });
    // Last month's bill doesn't count; this month's does, being more than the jobs counted.
    await billed(new Date(monthOf(Date.now()).getTime() - DAY_MS), 9);
    expect((await accountSpend(db, installationId, "ubicloud")).spentUsd).toBeCloseTo(rate, 6);
    await billed(monthOf(Date.now()), 3);
    expect((await accountSpend(db, installationId, "ubicloud")).spentUsd).toBe(3);
    expect((await workspaceSpend(db, installationId, {})).spend.ubicloud).toBe(3);
    // A one-time limit keeps RelayRunner's own count: the bill covers only this month.
    expect(
      (await accountSpend(db, installationId, "ubicloud", Date.now(), true)).spentUsd,
    ).toBeCloseTo(rate, 6);
  });

  test("a monthly limit leaves out what a provider's free minutes are worth", async () => {
    const db = createDb(env.DB);
    const { id: workspaceId, installationId } = await workspace();
    const label = "avrea-ubuntu-24.04-2-vcpu";
    const minuteUsd = freeMinuteUsd(BASE_BOOK).avrea;
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    const { spentUsd } = await accountSpend(db, installationId, "avrea");
    expect(spentUsd).toBeGreaterThan(0);
    const past = async (freeMinutes: number) =>
      (await accountSpend(db, installationId, "avrea", Date.now(), false, freeMinutes)).spentUsd;
    // Without free minutes every job counts; with more than were used, none do.
    expect(await past(0)).toBeCloseTo(spentUsd, 6);
    expect(await past(0.1)).toBeCloseTo(spentUsd - 0.1 * minuteUsd, 6);
    expect(await past(3000)).toBe(0);
    // Avrea's bill is already past its credit, so nothing more comes off it.
    await db.insert(schema.providerDailyUsage).values({
      workspaceId,
      provider: "avrea",
      day: monthOf(Date.now()),
      unit: ACCOUNT_MONTH_UNIT,
      quantity: 1000,
      costUsd: 3,
      syncedAt: new Date(),
    });
    expect(await past(3000)).toBe(3);
    expect((await workspaceSpend(db, installationId, {})).billed.avrea).toBe(3);
  });

  test("counts a one-time limit across months until it's reset", async () => {
    const db = createDb(env.DB);
    const { installationId } = await workspace();
    const label = "blacksmith-4vcpu-ubuntu-2404";
    const rate = listRate(BASE_BOOK, "blacksmith", label)!;
    const total = () => accountSpend(db, installationId, "blacksmith", Date.now(), true);
    // Last month's job counts toward the one-time limit but not this month's spend.
    await deliver(installationId, {
      labels: [label],
      runnerGroupName: null,
      completedAt: monthOf(Date.now()).getTime() - DAY_MS,
    });
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    expect((await accountSpend(db, installationId, "blacksmith")).spentUsd).toBeCloseTo(rate, 6);
    expect((await total()).spentUsd).toBeCloseTo(2 * rate, 6);
    expect((await workspaceSpendTotals(db, installationId)).blacksmith).toBeCloseTo(2 * rate, 6);
    // A reset starts the count over; the month's spend is untouched.
    expect((await resetProviderSpend(db, installationId, "blacksmith")).previousUsd).toBeCloseTo(
      2 * rate,
      6,
    );
    expect((await total()).spentUsd).toBe(0);
    await deliver(installationId, { labels: [label], runnerGroupName: null });
    expect((await total()).spentUsd).toBeCloseTo(rate, 6);
    expect((await accountSpend(db, installationId, "blacksmith")).spentUsd).toBeCloseTo(
      2 * rate,
      6,
    );
    // A provider never used resets from nothing.
    expect((await resetProviderSpend(db, installationId, "depot")).previousUsd).toBe(0);
    expect((await workspaceSpendTotals(db, installationId)).depot).toBe(0);
  });

  test("a reset day counts the period so far again, then every job after it", async () => {
    const db = createDb(env.DB);
    const { id: workspaceId, installationId } = await workspace();
    const now = Date.UTC(2026, 10, 20, 12);
    const label = "blacksmith-4vcpu-ubuntu-2404";
    const rate = listRate(BASE_BOOK, "blacksmith", label)!;
    const finish = (completedAt: number, provider = label) =>
      deliver(installationId, { labels: [provider], runnerGroupName: null, completedAt });
    const spent = async () => (await accountSpend(db, installationId, "blacksmith", now)).spentUsd;
    const set = (day: number) => setResetDay(db, BASE_BOOK, installationId, "blacksmith", day, now);
    // The last moment before the period, its first, and another provider's job inside it.
    await finish(Date.UTC(2026, 10, 15) - 1);
    await finish(Date.UTC(2026, 10, 15));
    await finish(now - DAY_MS, "depot-ubuntu-24.04");
    expect(await spent()).toBeCloseTo(2 * rate, 6);

    await set(15);
    expect(await spent()).toBeCloseTo(rate, 6);
    await finish(now - 1000);
    expect(await spent()).toBeCloseTo(2 * rate, 6);
    // Setting it again counts the same jobs, not twice.
    await set(15);
    expect(await spent()).toBeCloseTo(2 * rate, 6);

    // Each provider keeps its own month, and a bill for the calendar month isn't this period's.
    await db.insert(schema.providerDailyUsage).values({
      workspaceId,
      provider: "blacksmith",
      day: monthOf(now),
      unit: ACCOUNT_MONTH_UNIT,
      quantity: 1000,
      costUsd: 9,
      syncedAt: new Date(),
    });
    const { spend: all } = await workspaceSpend(
      db,
      installationId,
      (await resetDays(db, installationId)).resetDays,
      now,
    );
    expect(all.blacksmith).toBeCloseTo(2 * rate, 6);
    expect(all.depot).toBeGreaterThan(0);
    expect(await spent()).toBeCloseTo(2 * rate, 6);

    // The calendar month was counted all along, so the 1st needs no recount.
    await db.delete(schema.providerDailyUsage);
    await set(1);
    expect((await resetDays(db, installationId)).resetDays).toEqual({});
    expect(await spent()).toBeCloseTo(3 * rate, 6);
  });

  test("a reset day adds up what Jog charged since, and takes a bill that began inside it", async () => {
    const db = createDb(env.DB);
    const { id: workspaceId, installationId } = await workspace();
    const now = Date.UTC(2026, 11, 20, 12);
    const row = (provider: string, unit: string, day: string, costUsd: number) => ({
      workspaceId,
      provider,
      unit,
      day: new Date(`${day}T00:00:00Z`),
      quantity: 1,
      costUsd,
      syncedAt: new Date(now),
    });
    await db.insert(schema.providerDailyUsage).values([
      row("jog", "jobs", "2026-12-14", 5),
      row("jog", "jobs", "2026-12-15", 2),
      row("jog", "jobs", "2026-12-16", 1),
      // Left from before the daily charges were added up.
      row("jog", ACCOUNT_MONTH_UNIT, "2026-12-01", 50),
      row("avrea", ACCOUNT_MONTH_UNIT, "2026-12-15", 4),
      row("ubicloud", ACCOUNT_MONTH_UNIT, "2026-12-01", 9),
    ]);
    const spent = async () => {
      const { spend: all } = await workspaceSpend(
        db,
        installationId,
        (await resetDays(db, installationId)).resetDays,
        now,
      );
      for (const provider of ["jog", "avrea", "ubicloud"] as const)
        expect((await accountSpend(db, installationId, provider, now)).spentUsd).toBe(
          all[provider] ?? 0,
        );
      return all;
    };
    expect(await spent()).toEqual({ jog: 8, avrea: 4, ubicloud: 9 });
    for (const provider of ["jog", "avrea", "ubicloud"] as const)
      await setResetDay(db, BASE_BOOK, installationId, provider, 15, now);
    expect(await spent()).toEqual({ jog: 3, avrea: 4, ubicloud: 0 });
  });

  test("a provider's own day counts until someone picks another, and again once they pick it back", async () => {
    const db = createDb(env.DB);
    const { id: workspaceId, installationId } = await workspace();
    const now = Date.UTC(2026, 10, 20, 12);
    const label = "groundbox-4vcpu";
    // Each job ran half a minute, which Groundbox bills by the second.
    const each = listRate(BASE_BOOK, "groundbox", label, Date.UTC(2026, 10, 16))! / 2;
    const spent = async () =>
      (await accountSpend(db, installationId, "groundbox", now)).spentUsd / each;
    const report = (day: number) => setReportedDay(db, workspaceId, "groundbox", day, now);
    const pick = (day: number) => setResetDay(db, BASE_BOOK, installationId, "groundbox", day, now);
    const days = () => resetDays(db, installationId);
    const connection = { workspaceId, provider: "groundbox" };
    await db
      .insert(schema.providerConnection)
      .values({ ...connection, token: "v1.sealed", tokenHint: "cret", options: {} });
    // One job in each period: from the 1st, the 12th and the 15th.
    for (const day of [5, 13, 16])
      await deliver(installationId, {
        labels: [label],
        runnerGroupName: null,
        completedAt: Date.UTC(2026, 10, day),
      });
    expect(await spent()).toBeCloseTo(3, 6);

    await report(12);
    expect(await days()).toEqual({
      resetDays: { groundbox: 12 },
      reportedDays: { groundbox: 12 },
    });
    expect(await spent()).toBeCloseTo(2, 6);
    await pick(15);
    expect(await spent()).toBeCloseTo(1, 6);
    // The 1st is a pick like any other here, and a new date from the provider leaves it alone.
    await pick(1);
    await report(13);
    expect(await days()).toEqual({ resetDays: {}, reportedDays: { groundbox: 13 } });
    expect(await spent()).toBeCloseTo(3, 6);

    // Picking the provider's day follows it again, to wherever it moves.
    await pick(13);
    expect(await spent()).toBeCloseTo(2, 6);
    await report(14);
    expect((await days()).resetDays).toEqual({ groundbox: 14 });
    expect(await spent()).toBeCloseTo(1, 6);
    // So does a pick the provider's day comes to match.
    await pick(15);
    await report(15);
    await report(12);
    expect((await days()).resetDays).toEqual({ groundbox: 12 });

    // The day goes with the connection, and a sync still running then can't bring it back.
    await db.delete(schema.providerConnection);
    await expect(report(13)).rejects.toThrow();
    expect(await days()).toEqual({ resetDays: {}, reportedDays: {} });
    expect(await spent()).toBeCloseTo(3, 6);
  });
});

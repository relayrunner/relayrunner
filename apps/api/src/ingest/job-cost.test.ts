import type { WorkflowJob } from "@relayrunner/github-webhooks";
import { sandboxLabel } from "@relayrunner/providers/sandbox";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, type Db, schema } from "../db/index.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { loadPriceBook } from "../providers/prices/prices.ts";
import { minuteRate } from "../reports/minute-rates.ts";
import * as testing from "../testing.ts";
import {
  COST_BASIS,
  type CostedJob,
  estimateJobCost,
  receiptJobCost,
  USAGE_TYPE,
} from "./job-cost.ts";
import { recordJobTiming } from "./job-timings.ts";

const completedAt = new Date("2026-12-15T12:00:00Z");
const startedAt = new Date(completedAt.getTime() - 150_000); // 2.5 minutes: bills 3 minutes
const PRIVATE_REPO = 90_001;
const PUBLIC_REPO = 90_002;
const INSTALLATION = 9_000;

let db: Db;

beforeAll(async () => {
  const env = await testing.createTestEnv();
  db = createDb(env.DB);
  await db.insert(schema.githubInstallation).values({
    id: INSTALLATION,
    accountId: INSTALLATION,
    accountLogin: "cost-org",
    accountType: "Organization",
  });
  await db.insert(schema.githubRepository).values([
    {
      id: PRIVATE_REPO,
      installationId: INSTALLATION,
      fullName: "acme/private",
      private: true,
      githubStateAt: completedAt,
    },
    {
      id: PUBLIC_REPO,
      installationId: INSTALLATION,
      fullName: "acme/public",
      private: false,
      githubStateAt: completedAt,
    },
  ]);
});

const job = (overrides: Partial<CostedJob>): CostedJob => ({
  id: 1,
  labels: ["ubuntu-latest"],
  runnerName: "runner",
  runnerGroupName: "GitHub Actions",
  repositoryId: PRIVATE_REPO,
  startedAt,
  completedAt,
  ...overrides,
});

const estimate = async (overrides: Partial<CostedJob>) =>
  estimateJobCost(db, await loadPriceBook(db), job(overrides));

describe("estimateJobCost", () => {
  test("GitHub's runners in a private repo: billed minutes at GitHub's rate", async () => {
    const perMinute = minuteRate(
      await loadPriceBook(db),
      ["ubuntu-latest"],
      "GitHub Actions",
      true,
      completedAt.getTime(),
    );
    expect(perMinute).toBeGreaterThan(0);
    expect(await estimate({})).toEqual({
      usageType: USAGE_TYPE.github,
      provider: "github",
      costMicros: Math.round(3 * perMinute * 1_000_000),
      costBasis: COST_BASIS.estimated,
    });
  });

  test.each([
    ["to the second", "depot-ubuntu-24.04-4", 2.5],
    ["in whole minutes", "blacksmith-4vcpu-ubuntu-2404", 3],
  ])("a provider that bills %s", async (_, label, minutes) => {
    const book = await loadPriceBook(db);
    const perMinute = minuteRate(book, [label], null, true, completedAt.getTime());
    expect(perMinute).toBeGreaterThan(0);
    expect(await estimate({ labels: [label], runnerGroupName: null })).toMatchObject({
      usageType: USAGE_TYPE.subscription,
      costMicros: Math.round(minutes * perMinute * 1_000_000),
    });
  });

  test("GitHub's standard runners in a public repo are free", async () => {
    expect(await estimate({ repositoryId: PUBLIC_REPO })).toEqual({
      usageType: USAGE_TYPE.github,
      provider: "github",
      costMicros: 0,
      costBasis: COST_BASIS.free,
    });
  });

  test.each([
    [["ubuntu-24.04-16core"], "linux-16-core"],
    [["windows-8-cores"], "windows-8-core"],
    [["macos-latest-xlarge"], "macos-xl"],
  ])("a larger runner (%j) pays its rate, in a public repo too", async (labels, rate) => {
    const book = await loadPriceBook(db);
    const perMinute = book.usd("github", rate, completedAt.getTime())!;
    expect(perMinute).toBeGreaterThan(0);
    for (const repositoryId of [PUBLIC_REPO, PRIVATE_REPO])
      expect(await estimate({ labels, repositoryId })).toEqual({
        usageType: USAGE_TYPE.github,
        provider: "github",
        costMicros: Math.round(3 * perMinute * 1_000_000),
        costBasis: COST_BASIS.estimated,
      });
  });

  test("a hosted label nothing prices is never free: the ubuntu-latest floor", async () => {
    const floor = await estimate({ labels: ["ubuntu-latest"] });
    expect(await estimate({ labels: ["ubuntu-custom-image"], repositoryId: PUBLIC_REPO })).toEqual(
      floor,
    );
  });

  test("a provider's runner on the workspace's own account: its list price", async () => {
    const cost = await estimate({
      labels: ["blacksmith-4vcpu-ubuntu-2404"],
      runnerGroupName: "Default",
    });
    expect(cost).toMatchObject({
      usageType: USAGE_TYPE.subscription,
      provider: "blacksmith",
      costBasis: COST_BASIS.estimated,
    });
    expect(cost!.costMicros).toBeGreaterThan(0);
  });

  test.each([
    [["self-hosted", "linux"], "Default"],
    [["rr-0123456789ab"], "Default"],
    [["build-box"], "Default"],
  ])("a runner the workspace hosts (%j) is free", async (labels, group) => {
    expect(await estimate({ labels, runnerGroupName: group })).toEqual({
      usageType: USAGE_TYPE.machine,
      provider: "machine",
      costMicros: 0,
      costBasis: COST_BASIS.free,
    });
  });

  describe("a Credits job", () => {
    const label = sandboxLabel("mock", 2, "abcdef0123456789");
    beforeAll(async () => {
      await db.insert(schema.runnerRequest).values({
        requestId: "req_cost",
        provider: "mock",
        workspaceId: "w-cost",
        repositoryId: PRIVATE_REPO,
        repo: "acme/private",
        runId: 1,
        runAttempt: 1,
        label,
        cpus: 2,
        memoryGb: 4,
        maxRuntimeSeconds: 3600,
        customer: "w-cost",
        state: "ended",
        requestedAt: startedAt,
        updatedAt: completedAt,
      });
      await testing.linkLeasePrice(db, "req_cost");
    });
    const credits = (overrides: Partial<CostedJob>) =>
      estimate({ labels: [label], runnerGroupName: "Default", ...overrides });

    test("the seconds it ran at the sell price of its lease's listed price", async () => {
      expect(await credits({})).toEqual({
        usageType: USAGE_TYPE.credits,
        provider: "mock",
        // 150 s at $0.0036 a minute.
        costMicros: 9000,
        costBasis: COST_BASIS.estimated,
      });
    });

    test("billed as the provider bills: never under the listed price's minimum", async () => {
      // 20 s runs, but the mock's listed price bills at least 60 s: $0.0036.
      expect(await credits({ startedAt: new Date(completedAt.getTime() - 20_000) })).toMatchObject({
        costMicros: 3600,
        costBasis: COST_BASIS.estimated,
      });
    });

    test("its receipt's charge, once the receipt is written", async () => {
      await db.insert(schema.receipt).values({
        requestId: "req_cost",
        workspaceId: "w-cost",
        githubAccountId: INSTALLATION,
        provider: "mock",
        billedSeconds: 180,
        microsPerMinute: 3600,
        amountMicros: 10_800,
        jobId: 77,
        acceptedAt: startedAt,
        createdAt: completedAt,
      });
      expect(await credits({ id: 77 })).toEqual({
        usageType: USAGE_TYPE.credits,
        provider: "mock",
        costMicros: 10_800,
        costBasis: COST_BASIS.receipt,
      });
    });
  });

  test("no cost for a pick job, or a job no runner ran", async () => {
    expect(await estimate({ labels: ["relayrunner"] })).toBeNull();
    expect(await estimate({ runnerName: null })).toBeNull();
    expect(await estimate({ startedAt: null })).toBeNull();
  });
});

describe("recordJobTiming", () => {
  const deliver = async (
    id: number,
    status: "in_progress" | "completed",
    change: Partial<WorkflowJob> = {},
  ) =>
    recordJobTiming(
      db,
      {
        event: "workflow_job",
        deliveryId: `cost-${id}-${status}`,
        action: status,
        installationId: INSTALLATION,
        receivedAt: completedAt.toISOString(),
        repository: { id: PRIVATE_REPO, fullName: "acme/private" },
        job: {
          id,
          runId: id,
          runAttempt: 1,
          name: "test",
          workflowName: "CI",
          status,
          conclusion: status === "completed" ? "success" : null,
          labels: ["ubuntu-latest"],
          headBranch: "main",
          headSha: "abc",
          runnerName: "runner",
          runnerGroupName: "GitHub Actions",
          createdAt: startedAt.toISOString(),
          startedAt: startedAt.toISOString(),
          completedAt: status === "completed" ? completedAt.toISOString() : null,
          ...change,
        },
      },
      await findInstallationAndWorkspace(db, INSTALLATION),
    );
  const row = async (id: number) =>
    (await db.select().from(schema.jobTiming).where(eq(schema.jobTiming.id, id)))[0]!;

  test("writes the estimate when the job finishes, and none while it runs", async () => {
    await deliver(501, "in_progress");
    expect(await row(501)).toMatchObject({ costMicros: null, costBasis: null });
    await deliver(501, "completed");
    expect(await row(501)).toMatchObject({
      usageType: USAGE_TYPE.github,
      provider: "github",
      costBasis: COST_BASIS.estimated,
      includedMicros: null,
    });
    expect((await row(501)).costMicros).toBeGreaterThan(0);
  });

  test("never overwrites a final cost that landed before the job's `completed`", async () => {
    await deliver(502, "in_progress");
    await db
      .update(schema.jobTiming)
      .set({ usageType: USAGE_TYPE.credits, costMicros: 1234, costBasis: COST_BASIS.receipt })
      .where(eq(schema.jobTiming.id, 502));
    await deliver(502, "completed");
    expect(await row(502)).toMatchObject({
      usageType: USAGE_TYPE.credits,
      costMicros: 1234,
      costBasis: COST_BASIS.receipt,
    });
    expect((await row(502)).completedAt).toEqual(completedAt);
  });

  test("a receipt written after the job finished replaces its estimate", async () => {
    await deliver(503, "completed");
    expect(await row(503)).toMatchObject({ costBasis: COST_BASIS.estimated });
    await receiptJobCost(db, { jobId: 503, provider: "mock", amountMicros: 4321 });
    expect(await row(503)).toMatchObject({
      usageType: USAGE_TYPE.credits,
      provider: "mock",
      costMicros: 4321,
      costBasis: COST_BASIS.receipt,
    });
    // A redelivered `completed` keeps it.
    await deliver(503, "completed");
    expect((await row(503)).costMicros).toBe(4321);
  });

  test("a Balance job that moved counts for the provider that ran it", async () => {
    const label = "relayrunner-ubicloud-2cpu-0123456789ab";
    const ran = "relayrunner-groundbox-2cpu-0123456789ab";
    const balance = { labels: [label], runnerName: null, runnerGroupName: null };
    await deliver(505, "in_progress", balance);
    expect(await row(505)).toMatchObject({ labels: [label] });
    await deliver(505, "completed", { ...balance, runnerName: `${ran}-2` });
    expect(await row(505)).toMatchObject({
      labels: [ran, label],
      usageType: USAGE_TYPE.credits,
      provider: "groundbox",
    });
  });

  test("a receipt for a job with no row yet writes nothing", async () => {
    await receiptJobCost(db, { jobId: 504, provider: "mock", amountMicros: 1 });
    expect(await db.select().from(schema.jobTiming).where(eq(schema.jobTiming.id, 504))).toEqual(
      [],
    );
  });
});

import type { ProviderReport, RouterFlow, UsageReport } from "@relayrunner/api-types";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import type { Breakdown } from "./breakdown.ts";
import { billedMinutesReader, jobBilledMinutes } from "./billed-minutes.ts";

const DEPOT = ["depot-ubuntu-24.04-4"];
const BLACKSMITH = ["blacksmith-4vcpu-ubuntu-2404"];

describe("billedMinutesReader", () => {
  const billedOn = billedMinutesReader();

  test.each([
    ["a provider that bills by the second", DEPOT, null, 1.5],
    ["a provider that bills whole minutes", BLACKSMITH, null, 4],
    ["a system its provider bills by the minute", ["instabox-macos"], null, 4],
    ["GitHub", ["ubuntu-latest"], "GitHub Actions", 4],
    ["a self-hosted runner", ["self-hosted", "linux"], "Default", 4],
    ["a label nobody claims", ["mystery"], "GitHub Actions", 4],
  ])("%s", (_, labels, group, minutes) => {
    expect(billedOn(labels, group, 90_000, 4)).toBe(minutes);
    expect(billedOn(JSON.stringify(labels), group, 90_000, 4)).toBe(minutes);
  });

  test("one job rounds up to the minute only where its provider does", () => {
    expect(jobBilledMinutes(DEPOT, null, 15_000)).toBe(0.25);
    expect(jobBilledMinutes(BLACKSMITH, null, 15_000)).toBe(1);
    expect(jobBilledMinutes(BLACKSMITH, null, 0)).toBe(1);
  });
});

describe("reports", () => {
  let env: Env;
  let cookie: string;

  const get = async <T>(path: string) => {
    const res = await testing.call(env, path, cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };

  // The same jobs on each provider, 15, 15 and 90 seconds long: 2 minutes, or 4 rounded up.
  beforeAll(async () => {
    env = await testing.createTestEnv();
    const { cookie: signedIn } = await testing.signIn(env);
    const created = await testing.createWorkspace(env, signedIn, "Seconds", "seconds");
    cookie = created.cookie;
    const installationId = 8600;
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: "seconds-org",
      accountType: "Organization",
    });
    await testing.useInstallation(env, created.workspace.id, installationId);
    const completed = Date.now() - 3_600_000;
    let id = 995_000;
    for (const labels of [DEPOT, BLACKSMITH])
      for (const seconds of [15, 15, 90]) {
        id += 1;
        await db.insert(schema.jobTiming).values({
          id,
          installationId,
          repositoryId: 860,
          repositoryFullName: "acme/app",
          runId: id,
          runAttempt: 1,
          workflowName: "CI",
          name: "test",
          labels,
          conclusion: "success",
          runnerName: "runner",
          startedAt: new Date(completed - seconds * 1000),
          completedAt: new Date(completed),
        });
      }
  });

  test("the provider pages", async () => {
    const depot = await get<ProviderReport>("/providers/depot?days=7");
    const blacksmith = await get<ProviderReport>("/providers/blacksmith?days=7");
    expect(depot.billedMinutes).toBe(2);
    expect(depot.cost).toBeCloseTo(2 * depot.runners[0]!.perMinute!, 3);
    expect(blacksmith.billedMinutes).toBe(4);
    expect(blacksmith.cost).toBeCloseTo(4 * blacksmith.runners[0]!.perMinute!, 3);
  });

  test("the Usage page, with nothing lost to rounding by the second", async () => {
    const usage = await get<UsageReport>("/usage?days=7");
    const row = (provider: string) => usage.byRunner.find((r) => r.key.startsWith(provider))!;
    expect(row("depot")).toMatchObject({
      billedMinutes: 2,
      shortBilledMinutes: 0.5,
      roundingCost: 0,
    });
    expect(row("depot").cost).toBeCloseTo(2 * row("depot").perMinute, 3);
    expect(row("blacksmith")).toMatchObject({ billedMinutes: 4, shortBilledMinutes: 2 });
    expect(row("blacksmith").roundingCost).toBeCloseTo(2 * row("blacksmith").perMinute, 3);
    expect(usage.totals.billedMinutes).toBe(6);
    expect(usage.wholeMinutes).toBe(8);
  });

  test("the breakdown and the flow chart", async () => {
    const breakdown = await get<Breakdown>("/usage/breakdown?by=provider&days=7");
    expect(Object.fromEntries(breakdown.rows.map((r) => [r.key, r.billedMinutes]))).toEqual({
      depot: 2,
      blacksmith: 4,
    });
    const flow = await get<RouterFlow>("/usage/flow?days=7");
    expect(Object.fromEntries(flow.links.map((l) => [l.provider, l.minutes]))).toEqual({
      depot: 2,
      blacksmith: 4,
    });
  });
});

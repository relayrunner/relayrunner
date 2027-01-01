import { includedAllowances, twoVcpuMinute } from "@relayrunner/providers";
import { describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import * as testing from "../testing.ts";
import { includedLedger, type JobUse, loadPools, type Pool, poolUse } from "./included-minutes.ts";

const DEC = Date.UTC(2026, 11, 10);
const JAN = Date.UTC(2027, 0, 2);

const pool = (pool: Partial<Pool>): Pool => ({
  provider: "github",
  minutes: 2000,
  usd: null,
  unit: "github",
  platforms: null,
  resetDay: 1,
  multipliers: {},
  ...pool,
});

const job = (use: Partial<JobUse>): JobUse => ({
  provider: "github",
  cost: 0.006,
  minutes: 1,
  vcpus: 2,
  platform: "x64",
  standard: true,
  ...use,
});

describe("includedLedger", () => {
  test("covers jobs until the month's minutes run out, then starts again next month", () => {
    const share = includedLedger([pool({ unit: "minute", provider: "jog" })]);
    const run = (minutes: number, at: number) => share(job({ provider: "jog", minutes }), at);
    expect(run(1500, DEC)).toEqual({ pool: 0, share: 1 });
    // 500 of these 1,000 minutes are left.
    expect(run(1000, DEC + 1)!.share).toBe(0.5);
    expect(run(100, DEC + 2)!.share).toBe(0);
    expect(run(100, JAN)!.share).toBe(1);
  });

  test("starts again on the provider's reset day", () => {
    const share = includedLedger([pool({ unit: "minute", provider: "jog", resetDay: 15 })]);
    const run = (at: number) => share(job({ provider: "jog", minutes: 2000 }), at)!.share;
    expect(run(Date.UTC(2026, 11, 14))).toBe(1);
    expect(run(Date.UTC(2026, 11, 15))).toBe(1);
    // January 2 is still in the period that began on December 15.
    expect(run(JAN)).toBe(0);
  });

  test("covers nothing for a provider without an allowance", () => {
    const share = includedLedger([pool({})]);
    expect(share(job({ provider: "depot" }), DEC)).toBeNull();
  });

  test("puts each system on the allowance that covers it", () => {
    const share = includedLedger([
      pool({ provider: "tuist", unit: "minute", minutes: 100, platforms: ["mac"] }),
      pool({ provider: "tuist", unit: "vcpu", minutes: 2500, platforms: ["x64", "arm"] }),
    ]);
    const mac = job({ provider: "tuist", platform: "mac", minutes: 100 });
    expect(share(mac, DEC)).toEqual({ pool: 0, share: 1 });
    expect(share(mac, DEC)).toEqual({ pool: 0, share: 0 });
    // The Linux minutes are their own.
    expect(share(job({ provider: "tuist", minutes: 100 }), DEC)).toEqual({ pool: 1, share: 1 });
    expect(share(job({ provider: "tuist", platform: "win" }), DEC)).toBeNull();
  });
});

describe("poolUse", () => {
  test("GitHub counts its minutes in Linux 2-core minutes, on standard runners only", () => {
    expect(poolUse(pool({}), job({ cost: 0.06 }))).toBeCloseTo(10);
    expect(poolUse(pool({}), job({ cost: 0.06, standard: false }))).toBe(0);
  });

  test("2 vCPU minutes go twice as fast on 4 vCPUs", () => {
    const vcpu = pool({ unit: "vcpu", provider: "blacksmith" });
    expect(poolUse(vcpu, job({ provider: "blacksmith", minutes: 10, vcpus: 4 }))).toBe(20);
    expect(poolUse(vcpu, job({ provider: "blacksmith", minutes: 10, vcpus: undefined }))).toBe(10);
  });

  test("price minutes go as fast as the job costs against the 2 vCPU runner", () => {
    const rate = twoVcpuMinute("jog")!;
    const price = pool({ unit: "price", provider: "jog" });
    expect(poolUse(price, job({ provider: "jog", cost: 10 * rate * 2 }))).toBeCloseTo(20);
  });

  test("a system can use them faster, as Groundbox's macOS and Windows do", () => {
    const groundbox = pool({
      unit: "vcpu",
      provider: "groundbox",
      multipliers: { win: 2, mac: 2.5 },
    });
    // A groundbox-macos minute (12 vCPUs) uses 15, and a 4 vCPU Windows minute 4.
    expect(poolUse(groundbox, job({ platform: "mac", vcpus: 12 }))).toBe(15);
    expect(poolUse(groundbox, job({ platform: "win", vcpus: 4 }))).toBe(4);
    expect(poolUse(groundbox, job({ vcpus: 4 }))).toBe(2);
  });

  test("a credit goes at list price", () => {
    expect(poolUse(pool({ unit: "usd", usd: 12, minutes: null }), job({ cost: 1.5 }))).toBe(1.5);
  });
});

describe("includedAllowances", () => {
  test("gives a plan every account is on", () => {
    expect(includedAllowances("blacksmith")).toMatchObject([{ minutes: 3000, unit: "vcpu" }]);
    expect(includedAllowances("avrea")).toMatchObject([{ usd: 12 }]);
  });

  test("gives a provider with paid plans only for the plan it names", () => {
    expect(includedAllowances("groundbox")).toEqual([]);
    expect(includedAllowances("groundbox", "free")).toHaveLength(1);
    expect(includedAllowances("groundbox", "monthly")).toEqual([]);
    expect(includedAllowances("depot")).toEqual([]);
  });
});

describe("loadPools", () => {
  test("starts Jog's minutes on its reset day, until Jog is connected and counts its own month", async () => {
    const env = await testing.createTestEnv();
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme-pools");
    const db = createDb(env.DB);
    const { installationId } = workspace;
    await db.insert(schema.providerResetDay).values({ installationId, provider: "jog", day: 15 });
    const jogDay = async () =>
      (await loadPools(db, installationId)).find((p) => p.provider === "jog")?.resetDay;
    expect(await jogDay()).toBe(15);
    await db.insert(schema.providerConnection).values({
      workspaceId: workspace.id,
      provider: "jog",
      token: "v1.sealed",
      tokenHint: "cret",
      options: {},
    });
    expect(await jogDay()).toBe(1);

    // Free minutes keep the day the provider reports, whatever is picked for its spend limit.
    const avrea = { workspaceId: workspace.id, provider: "avrea" };
    await db.batch([
      db
        .insert(schema.providerConnection)
        .values({ ...avrea, token: "v1.sealed", tokenHint: "cret", options: {} }),
      db.insert(schema.providerReportedDay).values({ ...avrea, day: 12 }),
      db.insert(schema.providerResetDay).values({ installationId, provider: "avrea", day: 20 }),
    ]);
    const pools = await loadPools(db, installationId);
    expect(pools.find((p) => p.provider === "avrea")?.resetDay).toBe(12);
  });
});

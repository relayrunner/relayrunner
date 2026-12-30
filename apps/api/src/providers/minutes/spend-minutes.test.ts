import { beforeAll, describe, expect, test } from "vitest";
import { jogMinutesView, type SpendMinutes, spendMinutes } from "./spend-minutes.ts";
import { monthOf } from "../prices/provider-spend.ts";
import { createDb, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import * as testing from "../../testing.ts";

let env: Env;
beforeAll(async () => {
  env = await testing.createTestEnv();
});

const now = new Date("2026-11-20T19:00:00Z").getTime();

async function installation() {
  const { cookie } = await testing.signIn(env);
  const slug = `acme-${crypto.randomUUID().slice(0, 8)}`;
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", slug);
  return { installationId: workspace.installationId, slug };
}

const spent = (installationId: number, provider: string, usd: number, at = now) =>
  createDb(env.DB)
    .insert(schema.providerSpendMonth)
    .values({ installationId, month: monthOf(at), provider, usdMicros: usd * 1_000_000, jobs: 1 });

describe("spendMinutes", () => {
  test("with no Checklane jobs, none of the 3,000 are used, and it's still counted", async () => {
    const { installationId, slug } = await installation();
    expect(await spendMinutes(createDb(env.DB), installationId, "checklane", now)).toMatchObject({
      status: "ok",
      reason: null,
      accountLogin: slug,
      quotaMinutes: 3_000,
      usedMinutes: 0,
      cycleStart: "2026-11-01T00:00:00.000Z",
    });
  });

  test("counts this month's spend in 2-vCPU minutes ($0.002 each)", async () => {
    const { installationId } = await installation();
    await spent(installationId, "checklane", 3);
    // Last month's and another provider's don't count.
    await spent(installationId, "checklane", 5, Date.UTC(2026, 9, 20));
    await spent(installationId, "blacksmith", 7);
    const minutes = await spendMinutes(createDb(env.DB), installationId, "checklane", now);
    expect(minutes.usedMinutes).toBeCloseTo(1_500, 6);
  });

  test("counts Jog's 5,000 in 2-vCPU minutes ($0.0012 each)", async () => {
    const { installationId } = await installation();
    await spent(installationId, "jog", 1.2);
    await spent(installationId, "checklane", 3);
    const minutes = await spendMinutes(createDb(env.DB), installationId, "jog", now);
    expect(minutes.quotaMinutes).toBe(5_000);
    expect(minutes.usedMinutes).toBeCloseTo(1_000, 6);
  });

  test("counts from the provider's reset day", async () => {
    const { installationId } = await installation();
    const db = createDb(env.DB);
    await spent(installationId, "checklane", 3);
    await db
      .insert(schema.providerResetDay)
      .values({ installationId, provider: "checklane", day: 15 });
    await db.insert(schema.providerSpendMonth).values({
      installationId,
      month: new Date("2026-11-15T00:00:00Z"),
      provider: "checklane",
      usdMicros: 1_000_000,
      jobs: 1,
    });
    const minutes = await spendMinutes(db, installationId, "checklane", now);
    expect(minutes.usedMinutes).toBeCloseTo(500, 6);
    expect(minutes).toMatchObject({
      cycleStart: "2026-11-15T00:00:00.000Z",
      resetsAt: "2026-12-15T00:00:00.000Z",
    });
  });
});

describe("jogMinutesView", () => {
  const estimate: SpendMinutes = {
    status: "ok",
    reason: null,
    accountLogin: "acme",
    quotaMinutes: 5000,
    usedMinutes: 3100,
    burnRatePerHour: null,
    cycleStart: "2026-12-15T00:00:00.000Z",
    resetsAt: "2027-01-15T00:00:00.000Z",
    syncedAt: null,
  };

  test("shows Jog's count for the calendar month when it gave one, and ours otherwise", () => {
    expect(jogMinutesView({ ok: false, reason: "not_connected" }, estimate)).toBe(estimate);
    const freeMinutes = { month: 5000, used: 4200, left: 800, pocketLeft: 0 };
    const balance = { availableUsd: 5, creditLineUsd: 0, freeMinutes };
    const reading = { ok: true, readAt: 0, account: { balance, organization: "" } } as const;
    expect(jogMinutesView(reading, estimate, Date.UTC(2026, 11, 20))).toMatchObject({
      accountLogin: "acme",
      usedMinutes: 4200,
      cycleStart: "2026-12-01T00:00:00.000Z",
      resetsAt: "2027-01-01T00:00:00.000Z",
      resetReported: true,
    });
  });
});

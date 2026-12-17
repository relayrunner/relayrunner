import { describe, expect, test } from "vitest";
import { costPrice } from "@relayrunner/providers";
import { balanceMicros } from "./balance.ts";
import { createDb, schema } from "./db/index.ts";
import { purchaseRow, writePurchase } from "./purchases.ts";
import { chargeMicros } from "./receipts.ts";
import { createTestEnv } from "./testing.ts";

const accepted = Date.parse("2026-12-15T10:00:00Z");
const usage = {
  rate: "mock-2vcpu-linux",
  quantity: "125",
  billedSeconds: 125,
  usageStartedAt: accepted + 5_000,
  usageEndedAt: accepted + 130_000,
};
const row = (requestId: string, tookJob = true, billedSeconds = usage.billedSeconds) =>
  purchaseRow({
    requestId,
    workspaceId: "w-purchases",
    githubAccountId: 77,
    provider: "mock",
    acceptedAt: accepted,
    createdAt: accepted + 200_000,
    usage: { ...usage, billedSeconds, quantity: String(billedSeconds) },
    tookJob,
  })!;

describe("purchaseRow", () => {
  test("prices the provider's billed seconds at costPrice on the day the runner was accepted", () => {
    const price = costPrice("mock", "mock-2vcpu-linux", "2026-12-15")!.microsPerMinute;
    expect(row("req_a")).toMatchObject({
      rate: "mock-2vcpu-linux",
      billedSeconds: 125,
      microsPerMinute: price,
      amountMicros: chargeMicros(125, price),
      tookJob: true,
      acceptedAt: new Date(accepted),
      usageStartedAt: new Date(accepted + 5_000),
    });
  });

  test("records a runner that never took its job, and a known zero as a zero", () => {
    expect(row("req_b", false)).toMatchObject({ tookJob: false, amountMicros: expect.any(Number) });
    expect(row("req_c", false, 0)).toMatchObject({ billedSeconds: 0, amountMicros: 0 });
  });

  test("is null for a rate without a cost price", () => {
    const priced = purchaseRow({
      requestId: "req_d",
      workspaceId: "w",
      githubAccountId: 1,
      provider: "mock",
      acceptedAt: accepted,
      createdAt: accepted,
      usage: { ...usage, rate: "mock-64vcpu-linux" },
      tookJob: false,
    });
    expect(priced).toBeNull();
  });
});

describe("writePurchase", () => {
  test("a repeated write records once, and never touches the workspace's balance", async () => {
    const db = createDb((await createTestEnv()).DB);
    const purchase = row("req_e", false);
    await writePurchase(db, purchase);
    await writePurchase(db, purchase);
    expect(await db.select().from(schema.purchase)).toEqual([
      expect.objectContaining({ requestId: "req_e", tookJob: false }),
    ]);
    expect(await balanceMicros(db, "w-purchases")).toBe(0);
  });
});

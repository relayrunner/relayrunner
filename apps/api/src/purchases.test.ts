import { describe, expect, test } from "vitest";
import { balanceMicros } from "./balance.ts";
import { createDb, schema } from "./db/index.ts";
import { purchaseRow, writePurchase } from "./purchases.ts";
import { createTestEnv, MOCK_PRICE } from "./testing.ts";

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
    price: MOCK_PRICE,
    tookJob,
  });

describe("purchaseRow", () => {
  test("prices the provider's billed seconds at the row the lease was stamped with", () => {
    expect(row("req_a")).toMatchObject({
      rate: "mock-2vcpu-linux",
      billedSeconds: 125,
      microsPerMinute: 3600,
      amountMicros: 7500,
      tookJob: true,
      acceptedAt: new Date(accepted),
      usageStartedAt: new Date(accepted + 5_000),
    });
  });

  test("records a runner that never took its job, and a known zero as a zero", () => {
    expect(row("req_b", false)).toMatchObject({ tookJob: false, amountMicros: expect.any(Number) });
    expect(row("req_c", false, 0)).toMatchObject({ billedSeconds: 0, amountMicros: 0 });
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

import { describe, expect, test } from "vitest";
import { createDb, schema } from "./db/index.ts";
import { readBalance } from "./balance.ts";
import {
  closeHold,
  HOLD_SWEEP_MS,
  holdFits,
  holdMicros,
  placeHold,
  routeHoldLabels,
  spendableMicros,
  sweepHolds,
} from "./holds.ts";
import { createTestEnv } from "./testing.ts";

const at = Date.parse("2026-12-15T10:00:00Z");
const day = "2026-12-15";

async function setup(creditMicros: number) {
  const db = createDb((await createTestEnv()).DB);
  await db.insert(schema.balanceCredit).values({
    id: "credit-holds",
    workspaceId: "w-holds",
    githubAccountId: 77,
    amountMicros: creditMicros,
    source: "stripe",
    idempotencyKey: "pi_holds",
    createdAt: new Date(at),
  });
  return db;
}
const hold = (requestId: string, when = at) => ({
  requestId,
  workspaceId: "w-holds",
  provider: "mock",
  label: `label-${requestId}`,
  at: when,
});

describe("holds", () => {
  test("a hold is 60 minutes at the provider's priciest runner rate", () => {
    expect(holdMicros("mock", day)).toBeGreaterThan(0);
    expect(holdMicros("blacksmith", day)).toBeNull();
  });

  test("places holds while the spendable balance covers them, and placing again changes nothing", async () => {
    const amount = holdMicros("mock", day)!;
    const db = await setup(amount * 2);
    expect(await placeHold(db, hold("a"))).toEqual({ placed: true, amountMicros: amount });
    expect(await placeHold(db, hold("a"))).toEqual({ placed: true, amountMicros: amount });
    expect(await placeHold(db, hold("b"))).toEqual({ placed: true, amountMicros: amount });
    expect(await holdFits(db, "w-holds", "mock", at)).toBe(false);
    expect(await placeHold(db, hold("c"))).toEqual({ placed: false, reason: "balance_low" });
    expect(await spendableMicros(db, "w-holds")).toBe(0);
    expect(await readBalance(db, "w-holds", at)).toEqual({
      balanceMicros: amount * 2,
      heldMicros: amount * 2,
      spendableMicros: 0,
      lowFor: ["mock"],
    });

    await closeHold(db, "a", "released", at);
    expect(await holdFits(db, "w-holds", "mock", at)).toBe(true);
    expect((await readBalance(db, "w-holds", at)).lowFor).toEqual([]);
    expect(await placeHold(db, hold("c"))).toMatchObject({ placed: true });
  });

  test("a closed hold stays closed", async () => {
    const db = await setup(10_000_000);
    await placeHold(db, hold("a"));
    await closeHold(db, "a", "settled", at);
    await closeHold(db, "a", "released", at + 1);
    const [row] = await db.select().from(schema.balanceHold);
    expect(row).toMatchObject({ state: "settled", closedAt: new Date(at) });
  });

  test("the sweep releases holds still active after a day", async () => {
    const db = await setup(10_000_000);
    await placeHold(db, hold("old", at - HOLD_SWEEP_MS - 1));
    await placeHold(db, hold("new"));
    expect(await sweepHolds(db, at)).toBe(1);
    const rows = await db.select().from(schema.balanceHold);
    expect(Object.fromEntries(rows.map((r) => [r.requestId, r.state]))).toEqual({
      old: "released",
      new: "active",
    });
  });

  test("routeHoldLabels lists only the workspace's active route holds", async () => {
    const db = await setup(10_000_000);
    await placeHold(db, { ...hold("route:label-r"), label: "label-r" });
    await placeHold(db, hold("req-1"));
    await placeHold(db, { ...hold("route:label-done"), label: "label-done" });
    await closeHold(db, "route:label-done", "released", at);
    expect(await routeHoldLabels(db, "w-holds")).toEqual(["label-r"]);
    expect(await routeHoldLabels(db, "w-other")).toEqual([]);
  });
});

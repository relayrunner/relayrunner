import { describe, expect, test } from "vitest";
import { createDb, schema } from "./db/index.ts";
import { readBalance } from "./balance.ts";
import {
  closeHold,
  HOLD_SWEEP_MS,
  holdAmount,
  holdFits,
  LEASE_HOLD_SWEEP_MS,
  linkHold,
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
// A hold placed with its lease: the hold id is the request id.
const hold = (requestId: string, when = at) => ({
  holdId: requestId,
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

  test("the sweep releases a route hold after a day, and a lease's only once its usage can't turn final", async () => {
    const db = await setup(100_000_000);
    const route = (id: string, when: number) => ({ ...hold(id, when), requestId: null });
    await placeHold(db, route("route:old", at - HOLD_SWEEP_MS - 1));
    await placeHold(db, route("route:new", at));
    await placeHold(db, hold("lease-day-old", at - HOLD_SWEEP_MS - 1));
    await placeHold(db, hold("lease-done", at - LEASE_HOLD_SWEEP_MS - 1));
    expect(await sweepHolds(db, at)).toBe(2);
    const rows = await db.select().from(schema.balanceHold);
    expect(Object.fromEntries(rows.map((r) => [r.holdId, r.state]))).toEqual({
      "route:old": "released",
      "route:new": "active",
      "lease-day-old": "active",
      "lease-done": "released",
    });
  });

  test("linking a route hold keeps its id, and settling finds it by the request", async () => {
    const db = await setup(10_000_000);
    const amount = holdMicros("mock", day)!;
    await placeHold(db, { ...hold("route:l:1"), requestId: null });
    expect(await linkHold(db, "route:l:1", "req-1")).toBe(true);
    // Linked once: a second request can't take the same hold.
    expect(await linkHold(db, "route:l:1", "req-2")).toBe(false);
    expect(await holdAmount(db, "req-1")).toBe(amount);
    await closeHold(db, "req-1", "settled", at);
    const [row] = await db.select().from(schema.balanceHold);
    expect(row).toMatchObject({ holdId: "route:l:1", requestId: "req-1", state: "settled" });
    // A later route on the same label places a hold of its own.
    await placeHold(db, { ...hold("route:l:2"), requestId: null });
    expect(await db.select().from(schema.balanceHold)).toHaveLength(2);
  });

  test("routeHoldLabels lists only the workspace's active route holds", async () => {
    const db = await setup(10_000_000);
    await placeHold(db, { ...hold("route:label-r"), requestId: null, label: "label-r" });
    await placeHold(db, hold("req-1"));
    await placeHold(db, { ...hold("route:label-done"), requestId: null, label: "label-done" });
    await closeHold(db, "route:label-done", "released", at);
    expect(await routeHoldLabels(db, "w-holds")).toEqual(["label-r"]);
    expect(await routeHoldLabels(db, "w-other")).toEqual([]);
  });
});

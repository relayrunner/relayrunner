import { describe, expect, test } from "vitest";
import { createDb, schema } from "./db/index.ts";
import { readBalance } from "./balance.ts";
import {
  closeHold,
  growHold,
  holdCover,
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
import { createTestEnv, MOCK_PRICE } from "./testing.ts";

const at = Date.parse("2026-12-15T10:00:00Z");
const amount = holdMicros(MOCK_PRICE);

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
  amountMicros: amount,
  vcpus: 2,
  at: when,
});

describe("holds", () => {
  test("a hold is 15 minutes at the sell price of the lease's row", () => {
    // $0.0036 a minute.
    expect(amount).toBe(54_000);
    expect(holdMicros({ priceUsd: "0.00006", unit: "machine_second" })).toBe(54_000);
    expect(holdMicros(MOCK_PRICE, 60)).toBe(216_000);
  });

  test.each([
    [0, 15, 10],
    [9.9, 15, 10],
    [10, 30, 25],
    [25, 45, 40],
    [40, 60, null],
    [90, 60, null],
  ])("after %d minutes a hold covers %d, and grows again at %s", (ran, minutes, next) => {
    expect(holdCover(ran * 60_000)).toEqual({
      minutes,
      growAfterMs: next === null ? null : next * 60_000,
    });
  });

  test("a hold grows only by money that isn't held or spent, and never shrinks", async () => {
    const db = await setup(amount * 3);
    await placeHold(db, hold("a"));
    await placeHold(db, hold("b"));
    const grow = (requestId: string, amountMicros: number) =>
      growHold(db, { requestId, workspaceId: "w-holds", amountMicros });
    expect(await grow("a", amount * 2 + 1)).toBe("balance_low");
    expect(await holdAmount(db, "a")).toBe(amount);
    expect(await grow("a", amount * 2)).toBe("held");
    expect(await spendableMicros(db, "w-holds")).toBe(0);
    expect(await grow("a", amount)).toBe("held");
    expect(await holdAmount(db, "a")).toBe(amount * 2);
    expect(await holdAmount(db, "b")).toBe(amount);

    await closeHold(db, "a", "settled", at);
    expect(await grow("a", amount * 3)).toBeNull();
    expect(await holdAmount(db, "a")).toBe(amount * 2);
  });

  test("places holds while the spendable balance covers them, and placing again changes nothing", async () => {
    const db = await setup(amount * 2);
    expect(await placeHold(db, hold("a"))).toEqual({ placed: true, amountMicros: amount });
    expect(await placeHold(db, hold("a"))).toEqual({ placed: true, amountMicros: amount });
    expect(await placeHold(db, hold("b"))).toEqual({ placed: true, amountMicros: amount });
    expect(await holdFits(db, "w-holds")).toBe(false);
    expect(await placeHold(db, hold("c"))).toEqual({ placed: false, why: "balance_low" });
    expect(await spendableMicros(db, "w-holds")).toBe(0);
    expect(await readBalance(db, "w-holds")).toEqual({
      balanceMicros: amount * 2,
      heldMicros: amount * 2,
      spendableMicros: 0,
    });

    await closeHold(db, "a", "released", at);
    expect(await holdFits(db, "w-holds")).toBe(true);
    expect((await readBalance(db, "w-holds")).spendableMicros).toBeGreaterThan(0);
    expect(await placeHold(db, hold("c"))).toMatchObject({ placed: true });
  });

  test("a provider's room is what's picked or running there, across workspaces", async () => {
    const db = await setup(10_000_000);
    const place = (id: string, change: object = {}) =>
      placeHold(db, { ...hold(id), vcpus: 4, limits: { vcpus: 8 }, ...change });
    const placed = { placed: true };
    const full = { placed: false, why: "provider_full" };
    expect(await place("a")).toMatchObject(placed);
    expect(await place("b", { vcpus: 8 })).toEqual(full);
    // Picked, and not queued on GitHub yet.
    const other = { workspaceId: "w-other", amountMicros: 0, requestId: null };
    expect(await place("b", other)).toMatchObject(placed);
    expect(await place("c")).toEqual(full);
    // Asked again for a hold it has: the answer stands.
    expect(await place("a")).toMatchObject(placed);
    expect(await place("elsewhere", { provider: "ubicloud" })).toMatchObject(placed);

    // Its hold stays until its usage is final, but its machine is gone.
    const lease = {
      requestId: "a",
      provider: "mock",
      workspaceId: "w-holds",
      repositoryId: 1,
      repo: "acme/app",
      runId: 1,
      runAttempt: 1,
      label: "label-a",
      cpus: 4,
      memoryGb: 16,
      maxRuntimeSeconds: 3600,
      customer: "c",
      requestedAt: new Date(at),
      updatedAt: new Date(at),
    };
    await db.insert(schema.runnerRequest).values({ ...lease, state: "online" });
    expect(await place("c")).toEqual(full);
    await db.update(schema.runnerRequest).set({ state: "ended" });
    expect(await place("c")).toMatchObject(placed);
    expect(await place("d")).toEqual(full);
    // The job never queued.
    await closeHold(db, "b", "released", at);
    expect(await place("d")).toMatchObject(placed);
    // A job already queued on its label isn't held back.
    expect(await place("late", { limits: undefined })).toMatchObject(placed);
    expect(await place("poor", { limits: { vcpus: 100 }, amountMicros: 99_000_000 })).toEqual({
      placed: false,
      why: "balance_low",
    });
  });

  test("a provider that limits jobs has room for that many, whatever their size", async () => {
    const db = await setup(10_000_000);
    const place = async (id: string, vcpus: number) =>
      (await placeHold(db, { ...hold(id), vcpus, limits: { jobs: 2 } })).placed;
    expect(await place("a", 2)).toBe(true);
    expect(await place("b", 16)).toBe(true);
    expect(await place("c", 2)).toBe(false);
    await closeHold(db, "a", "settled", at);
    expect(await place("c", 2)).toBe(true);
  });

  test("a provider that limits starts counts the last hour's, ended ones too", async () => {
    const db = await setup(10_000_000);
    const minutes = (n: number) => at + n * 60_000;
    const place = async (id: string, when: number, change: object = {}) =>
      (await placeHold(db, { ...hold(id, when), limits: { startsPerHour: 2 }, ...change })).placed;
    expect(await place("a", at)).toBe(true);
    await closeHold(db, "a", "settled", minutes(5));
    // Its job never queued, so it started nothing.
    expect(await place("route:b", minutes(10), { requestId: null })).toBe(true);
    expect(await place("c", minutes(11))).toBe(false);
    await closeHold(db, "route:b", "released", minutes(12));
    expect(await place("c", minutes(13))).toBe(true);
    expect(await place("d", minutes(59))).toBe(false);
    // An hour after the first.
    expect(await place("d", minutes(60))).toBe(true);
    expect(await place("e", minutes(61))).toBe(false);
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

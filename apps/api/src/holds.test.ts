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
  test("a hold is 60 minutes at the sell price of the lease's row", () => {
    // $0.0036 a minute.
    expect(amount).toBe(216_000);
    expect(holdMicros({ priceUsd: "0.00006", unit: "machine_second" })).toBe(216_000);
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

  describe("limits on jobs at once", () => {
    const limits = { workspaceJobs: 2, providerVcpus: null };
    const lease = (requestId: string, runnerState: "online" | "ended") => ({
      requestId,
      provider: "mock",
      workspaceId: "w-holds",
      repositoryId: 1,
      repo: "acme/app",
      runId: 1,
      runAttempt: 1,
      label: `label-${requestId}`,
      cpus: 2,
      memoryGb: 8,
      maxRuntimeSeconds: 3600,
      customer: "c",
      state: runnerState,
      requestedAt: new Date(at),
      updatedAt: new Date(at),
    });

    test("a workspace's jobs picked or running count, until their runner ends", async () => {
      const db = await setup(10_000_000);
      const requests = db.insert(schema.runnerRequest);
      expect(await placeHold(db, { ...hold("a"), limits })).toMatchObject({ placed: true });
      // Picked, and not queued on GitHub yet.
      expect(await placeHold(db, { ...hold("b"), requestId: null, limits })).toMatchObject({
        placed: true,
      });
      await requests.values(lease("a", "online"));
      const full = { placed: false, why: "workspace_limit" };
      expect(await placeHold(db, { ...hold("c"), limits })).toEqual(full);
      // Asked again for a hold it has: the answer stands.
      expect(await placeHold(db, { ...hold("b"), limits })).toMatchObject({ placed: true });
      const other = { ...hold("other"), workspaceId: "w-other", amountMicros: 0 };
      expect(await placeHold(db, { ...other, limits })).toMatchObject({ placed: true });

      // Its hold stays until its usage is final, but its machine is gone.
      await db.update(schema.runnerRequest).set({ state: "ended" });
      expect(await placeHold(db, { ...hold("c"), limits })).toMatchObject({ placed: true });
      expect(await placeHold(db, { ...hold("d"), limits })).toEqual(full);
      // The job never queued.
      await closeHold(db, "b", "released", at);
      expect(await placeHold(db, { ...hold("d"), limits })).toMatchObject({ placed: true });
      // A job already queued on its label isn't held back.
      expect(await placeHold(db, hold("late"))).toMatchObject({ placed: true });
    });

    test("a provider's vCPUs count across workspaces", async () => {
      const db = await setup(10_000_000);
      const vcpus = { workspaceJobs: 10, providerVcpus: 8 };
      const other = { ...hold("a"), workspaceId: "w-other", amountMicros: 0, vcpus: 4 };
      expect(await placeHold(db, { ...other, limits: vcpus })).toMatchObject({ placed: true });
      expect(await placeHold(db, { ...hold("b"), vcpus: 8, limits: vcpus })).toEqual({
        placed: false,
        why: "provider_limit",
      });
      expect(await placeHold(db, { ...hold("b"), vcpus: 4, limits: vcpus })).toMatchObject({
        placed: true,
      });
      const full = await placeHold(db, { ...hold("c"), limits: vcpus });
      expect(full).toEqual({ placed: false, why: "provider_limit" });
      const elsewhere = { ...hold("c"), provider: "ubicloud", limits: vcpus };
      expect(await placeHold(db, elsewhere)).toMatchObject({ placed: true });
    });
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

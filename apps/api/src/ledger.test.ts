import { describe, expect, test } from "vitest";
import {
  compareKeys,
  formatLedgerCursor,
  keyOf,
  mergeNewestFirst,
  parseLedgerCursor,
  type UnbalancedEntry,
  withRunningBalance,
} from "./ledger.ts";

const at = Date.parse("2026-12-15T10:00:00Z");

const topUp = (id: string, seconds: number, amountMicros = 1_000_000): UnbalancedEntry => ({
  kind: "top-up",
  id,
  createdAt: new Date(at + seconds * 1000).toISOString(),
  amountMicros,
  auto: false,
  granted: false,
  createdBy: null,
});

const charge = (id: string, seconds: number, amountMicros = -3600): UnbalancedEntry => ({
  kind: "charge",
  id,
  createdAt: new Date(at + seconds * 1000).toISOString(),
  amountMicros,
  provider: "mock",
  machine: "linux-x64-2cpu-8gib",
  microsPerMinute: 3600,
  billedSeconds: 60,
  run: null,
});

const ids = (entries: UnbalancedEntry[]) => entries.map((entry) => entry.id);

describe("compareKeys", () => {
  test("orders by time, then kind, then id", () => {
    const sorted = [
      charge("b", 5),
      topUp("a", 5),
      charge("a", 5),
      topUp("z", 1),
      charge("z", 9),
    ].sort((x, y) => compareKeys(keyOf(x), keyOf(y)));
    expect(ids(sorted)).toEqual(["z", "a", "b", "a", "z"]);
    expect(sorted.map((entry) => entry.kind)).toEqual([
      "top-up",
      "charge",
      "charge",
      "top-up",
      "charge",
    ]);
  });
});

describe("mergeNewestFirst", () => {
  test("interleaves two newest-first lists into one", () => {
    const topUps = [topUp("t2", 30), topUp("t1", 10)];
    const charges = [charge("c3", 40), charge("c2", 20), charge("c1", 5)];
    const { page, more } = mergeNewestFirst([topUps, charges], 10);
    expect(ids(page)).toEqual(["c3", "t2", "c2", "t1", "c1"]);
    expect(more).toBe(false);
  });

  test("stops at a page and says whether more follow", () => {
    const topUps = [topUp("t1", 10)];
    const charges = [charge("c3", 40), charge("c2", 20), charge("c1", 5)];
    expect(mergeNewestFirst([topUps, charges], 3)).toMatchObject({ more: true });
    expect(ids(mergeNewestFirst([topUps, charges], 3).page)).toEqual(["c3", "c2", "t1"]);
    expect(mergeNewestFirst([topUps, charges], 4).more).toBe(false);
  });

  test("puts a top-up after a charge from the same millisecond", () => {
    const { page } = mergeNewestFirst([[topUp("same", 10)], [charge("same", 10)]], 5);
    expect(page.map((entry) => entry.kind)).toEqual(["top-up", "charge"]);
  });

  test("handles an empty side", () => {
    expect(mergeNewestFirst([[], []], 25)).toEqual({ page: [], more: false });
    expect(ids(mergeNewestFirst([[topUp("t1", 1)], []], 25).page)).toEqual(["t1"]);
  });
});

describe("withRunningBalance", () => {
  test("works down from the newest entry's balance", () => {
    const page = [charge("c2", 30, -36), topUp("t1", 20, 5_000_000), charge("c1", 10, -2_000_000)];
    expect(withRunningBalance(page, 3_994_564).map((entry) => entry.balanceAfterMicros)).toEqual([
      3_994_564, 3_994_600, -1_005_400,
    ]);
  });

  test("leaves an empty page empty", () => {
    expect(withRunningBalance([], 0)).toEqual([]);
  });
});

describe("ledger cursors", () => {
  test("read back what they wrote", () => {
    for (const key of [
      { createdAt: at, kind: "charge" as const, id: "6b0f3c1e-1a2b-4c3d-9e8f-0123456789ab" },
      { createdAt: 0, kind: "top-up" as const, id: "credit_1" },
    ])
      expect(parseLedgerCursor(formatLedgerCursor(key))).toEqual(key);
  });

  test("refuse anything else", () => {
    for (const value of [
      "",
      "yesterday",
      "12.req",
      "12.refund.req",
      "12.charge.",
      "12.charge.req;drop",
      "-1.charge.a",
      `1.charge.${"a".repeat(101)}`,
    ])
      expect(parseLedgerCursor(value)).toBeNull();
  });
});

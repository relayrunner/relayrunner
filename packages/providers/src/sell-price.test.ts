import { describe, expect, test } from "vitest";
import { BASE_BOOK, dayMs, rateUnit } from "./prices.ts";
import { sellPrice } from "./sell-price.ts";

// Current prices are checked against the base list rather than as numbers, since they change.
const list = (provider: string, rate: string, day: string) =>
  Math.round(BASE_BOOK.usd(provider, rate, dayMs(day))! * 1_000_000);

describe("the price book", () => {
  test("knows the mock's rates, priced per runner", () => {
    for (const rate of ["mock-2vcpu-linux", "mock-4vcpu-linux"]) {
      expect(rateUnit("mock", rate), rate).toBe("runner");
      expect(BASE_BOOK.usd("mock", rate, dayMs("2026-12-15")), rate).toBeGreaterThan(0);
    }
  });
});

describe("sellPrice", () => {
  test("is the list price of each of the mock's rates, in whole micro-dollars a minute", () => {
    for (const rate of ["mock-2vcpu-linux", "mock-4vcpu-linux"]) {
      const price = sellPrice("mock", rate, "2026-12-15");
      expect(price, rate).toEqual({ microsPerMinute: list("mock", rate, "2026-12-15") });
      expect(price!.microsPerMinute, rate).toBeGreaterThan(0);
      expect(Number.isInteger(price!.microsPerMinute), rate).toBe(true);
    }
  });

  test("holds the oldest price for days before it", () => {
    expect(sellPrice("mock", "mock-2vcpu-linux", "2020-01-01")).toEqual(
      sellPrice("mock", "mock-2vcpu-linux", "2026-12-15"),
    );
  });

  test("follows the base list's price changes by day", () => {
    // Past prices don't change. Groundbox's 4 vCPU went from $0.006 to $0.007 a minute on 2026-12-01.
    expect(sellPrice("groundbox", "groundbox-4vcpu", "2026-11-30")).toEqual({
      microsPerMinute: 6000,
    });
    expect(sellPrice("groundbox", "groundbox-4vcpu", "2026-12-01")).toEqual({
      microsPerMinute: 7000,
    });
  });

  test("is null for a rate it can't price per runner", () => {
    expect(sellPrice("mock", "mock-64vcpu-linux", "2026-12-15")).toBeNull();
    expect(sellPrice("someone-new", "runner", "2026-12-15")).toBeNull();
    expect(sellPrice("ubicloud", "standard", "2026-12-15")).toBeNull();
    expect(sellPrice("mock", "mock-2vcpu-linux", "15 December 2026")).toBeNull();
  });
});

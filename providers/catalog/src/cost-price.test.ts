import { describe, expect, test } from "vitest";
import { costPrice } from "./cost-price.ts";
import { sellPrice } from "./sell-price.ts";

describe("costPrice", () => {
  test("is the list price, the same as sellPrice while there's no margin", () => {
    for (const rate of ["mock-2vcpu-linux", "mock-4vcpu-linux"]) {
      const cost = costPrice("mock", rate, "2026-12-15");
      expect(cost!.microsPerMinute, rate).toBeGreaterThan(0);
      expect(cost, rate).toEqual(sellPrice("mock", rate, "2026-12-15"));
    }
  });

  test("follows the base list's price changes by day", () => {
    expect(costPrice("groundbox", "groundbox-4vcpu", "2026-11-30")).toEqual({
      microsPerMinute: 6000,
    });
    expect(costPrice("groundbox", "groundbox-4vcpu", "2026-12-01")).toEqual({
      microsPerMinute: 7000,
    });
  });

  test("has no price for an unknown rate, an unknown provider or a bad day", () => {
    expect(costPrice("mock", "no-such-rate", "2026-12-15")).toBeNull();
    expect(costPrice("no-such-provider", "mock-2vcpu-linux", "2026-12-15")).toBeNull();
    expect(costPrice("mock", "mock-2vcpu-linux", "not-a-day")).toBeNull();
  });
});

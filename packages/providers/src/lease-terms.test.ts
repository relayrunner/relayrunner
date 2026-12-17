import { describe, expect, test } from "vitest";
import {
  servableRates,
  amountMicros,
  billingTerms,
  boundSeconds,
  ceilSeconds,
  decimalUnits,
  secondsDecimal,
  unitsDecimal,
} from "./lease-terms.ts";

describe("decimals", () => {
  test("read and write the contract's decimal strings exactly", () => {
    expect(decimalUnits("0.1")! + decimalUnits("0.2")!).toBe(decimalUnits("0.3"));
    expect(unitsDecimal(decimalUnits("384.500")!)).toBe("384.5");
    expect(unitsDecimal(0n)).toBe("0");
    for (const bad of ["-1", "1e3", "1.", ".5", "0.1234567890123", 5, null])
      expect(decimalUnits(bad)).toBeNull();
    expect(secondsDecimal(180)).toBe("180");
    expect(ceilSeconds("60.000001")).toBe(61);
    expect(ceilSeconds("60")).toBe(60);
  });

  test("an amount is exact, rounded half-up once", () => {
    // 1 s at 30 micros a minute is 0.5 micros: up.
    expect(amountMicros("1", 30)).toBe(1);
    expect(amountMicros("1", 29)).toBe(0);
    expect(amountMicros("384", 8000)).toBe(51200);
    expect(amountMicros("bad", 8000)).toBe(0);
  });
});

describe("boundSeconds", () => {
  const terms = { minimumSeconds: 60, incrementSeconds: 60 };
  const at = Date.parse("2026-12-16T00:00:00Z");

  test("is the lease's own time plus two minutes, rounded to the increment", () => {
    expect(
      boundSeconds({ terms, maxRuntimeSeconds: 3600, acceptedAt: at, endRef: at + 301_000 }),
    ).toBe(480);
  });

  test("never below the minimum nor above the max runtime", () => {
    const big = { minimumSeconds: 300, incrementSeconds: 60 };
    expect(boundSeconds({ terms: big, maxRuntimeSeconds: 3600, acceptedAt: at, endRef: at })).toBe(
      300,
    );
    expect(
      boundSeconds({ terms, maxRuntimeSeconds: 3600, acceptedAt: at, endRef: at + 5 * 3600_000 }),
    ).toBe(3600);
    expect(boundSeconds({ terms, maxRuntimeSeconds: 3601, acceptedAt: at, endRef: null })).toBe(
      3660,
    );
  });

  test("an unknown provider is bounded at the routed caps", () => {
    expect(billingTerms("luxor")).toEqual({ minimumSeconds: 300, incrementSeconds: 60 });
  });
});

describe("servableRates", () => {
  test("offers the mock's machine rates that have a cost and a sell price", () => {
    expect(servableRates("mock", "2026-12-16")).toEqual(["mock-2vcpu-linux", "mock-4vcpu-linux"]);
    expect(servableRates("nobody", "2026-12-16")).toEqual([]);
  });
});

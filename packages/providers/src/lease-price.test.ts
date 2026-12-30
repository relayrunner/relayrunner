import { describe, expect, test } from "vitest";
import { cheapestFit, leaseCostMicros, microsPerMinute, sellMicros } from "./lease-price.ts";
import { catalogListedPrices, machinePricesOf, type MachinePrice } from "./price-file.ts";

const price = (
  key: string,
  cpus: number,
  priceUsd: string,
  unit: MachinePrice["unit"] = "machine_minute",
): MachinePrice => ({
  key,
  item: "machine",
  basis: "fixed",
  priceUsd,
  unit,
  shape: { os: "linux", arch: "x64", cpus, memoryGib: cpus * 4 },
  tier: null,
  minimumSeconds: 60,
  incrementSeconds: 1,
  from: null,
  entry: { key },
});
const linux = { os: "linux", arch: "x64" };

describe("cheapestFit", () => {
  const prices = [
    price("big", 8, "0.009"),
    price("small", 2, "0.0036"),
    price("mid", 4, "0.00011", "machine_second"),
  ];

  test("is the cheapest price whose machine meets every minimum, across units", () => {
    expect(cheapestFit(prices, { ...linux, cpus: 2 })?.key).toBe("small");
    // 4 vCPU: mid is $0.0066 a minute, big $0.009.
    expect(cheapestFit(prices, { ...linux, cpus: 3 })).toBe(prices[2]);
    expect(cheapestFit(prices, { ...linux, cpus: 16 })).toBeNull();
    expect(cheapestFit(prices, { os: "windows", arch: "x64" })).toBeNull();
  });

  test("prices PC Place's machines by the size its adapter picks", () => {
    const prices = machinePricesOf(catalogListedPrices("pcplace")!);
    const perHour = (cpus: number) => {
      const found = cheapestFit(prices, { ...linux, cpus, memoryGib: cpus * 2 });
      return found && leaseCostMicros("3600", found);
    };
    expect([2, 3, 4, 8].map(perHour)).toEqual([30_000, 58_000, 58_000, null]);
  });

  test("skips a tiered price, however cheap", () => {
    const flex = { ...price("flex", 4, "0.0001"), tier: "flex" };
    expect(cheapestFit([flex, price("std", 4, "0.007")], { ...linux, cpus: 4 })?.key).toBe("std");
    expect(cheapestFit([flex], { ...linux, cpus: 4 })).toBeNull();
  });

  test("breaks a tie by key", () => {
    expect(cheapestFit([price("b", 2, "0.2"), price("a", 2, "0.2")], linux)?.key).toBe("a");
  });
});

describe("leaseCostMicros", () => {
  test("is exact, rounded half-up once", () => {
    const minute = { priceUsd: "0.0036", unit: "machine_minute" as const };
    expect(leaseCostMicros("90", minute)).toBe(5400);
    expect(leaseCostMicros("3600", minute)).toBe(216_000);
    expect(leaseCostMicros("0.5", minute)).toBe(30);
    expect(leaseCostMicros("1", { priceUsd: "0.00003", unit: "machine_minute" })).toBe(1);
    expect(leaseCostMicros("1", { priceUsd: "0.0000299", unit: "machine_minute" })).toBe(0);
    expect(leaseCostMicros("384", { priceUsd: "0.00011", unit: "machine_second" })).toBe(42_240);
    expect(leaseCostMicros("bad", minute)).toBe(0);
  });

  test("a minute's price, and the sale is the cost until a margin arrives", () => {
    expect(microsPerMinute({ priceUsd: "0.0036", unit: "machine_minute" })).toBe(3600);
    expect(sellMicros(5400)).toBe(5400);
  });
});

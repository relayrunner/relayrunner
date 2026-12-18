import { describe, expect, test } from "vitest";
import { cheapestRow, leaseCostMicros, microsPerMinute, sellMicros } from "./lease-price.ts";
import type { LeaseRow } from "./price-file.ts";

const row = (
  rate: string,
  cpus: number,
  priceUsd: string,
  unit: LeaseRow["unit"] = "machine_minute",
): LeaseRow => ({
  rate,
  item: "machine",
  basis: "fixed",
  priceUsd,
  unit,
  shape: { os: "linux", arch: "x64", cpus, memoryGib: cpus * 4 },
  tier: null,
  minimumSeconds: 60,
  incrementSeconds: 1,
  from: null,
  entry: { rate },
});
const linux = { os: "linux", arch: "x64" };

describe("cheapestRow", () => {
  const rows = [
    row("big", 8, "0.009"),
    row("small", 2, "0.0036"),
    row("mid", 4, "0.00011", "machine_second"),
  ];

  test("is the cheapest row whose machine meets every minimum, across units", () => {
    expect(cheapestRow(rows, { ...linux, cpus: 2 })?.rate).toBe("small");
    // 4 vCPU: mid is $0.0066 a minute, big $0.009.
    expect(cheapestRow(rows, { ...linux, cpus: 3 })).toBe(rows[2]);
    expect(cheapestRow(rows, { ...linux, cpus: 16 })).toBeNull();
    expect(cheapestRow(rows, { os: "windows", arch: "x64" })).toBeNull();
  });

  test("skips a tiered row, however cheap", () => {
    const flex = { ...row("flex", 4, "0.0001"), tier: "flex" };
    expect(cheapestRow([flex, row("std", 4, "0.007")], { ...linux, cpus: 4 })?.rate).toBe("std");
    expect(cheapestRow([flex], { ...linux, cpus: 4 })).toBeNull();
  });

  test("breaks a tie by rate id", () => {
    expect(cheapestRow([row("b", 2, "0.2"), row("a", 2, "0.2")], linux)?.rate).toBe("a");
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

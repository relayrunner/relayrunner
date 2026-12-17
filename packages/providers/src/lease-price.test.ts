import { describe, expect, test } from "vitest";
import { cheapestRow, leaseCostMicros, microsPerMinute, sellMicros } from "./lease-price.ts";
import type { LeaseRow } from "./price-file.ts";

const row = (
  rate: string,
  cpus: number,
  priceUsd: string,
  unit: LeaseRow["unit"] = "machine_hour",
) => ({
  rate,
  priceUsd,
  unit,
  shape: { os: "linux", arch: "x64", cpus, memoryGib: cpus * 4 },
  minimumSeconds: 60,
  incrementSeconds: 1,
});
const linux = { os: "linux", arch: "x64" };

describe("cheapestRow", () => {
  const rows = [
    row("big", 8, "0.5"),
    row("small", 2, "0.216"),
    row("mid", 4, "0.00011", "machine_second"),
  ];

  test("is the cheapest row whose machine meets every minimum, across units", () => {
    expect(cheapestRow(rows, { ...linux, cpus: 2 })?.rate).toBe("small");
    // 4 vCPU: mid is $0.396 an hour, big $0.5.
    expect(cheapestRow(rows, { ...linux, cpus: 3 })).toEqual({
      rate: "mid",
      priceUsd: "0.00011",
      unit: "machine_second",
      minimumSeconds: 60,
      incrementSeconds: 1,
    });
    expect(cheapestRow(rows, { ...linux, cpus: 16 })).toBeNull();
    expect(cheapestRow(rows, { os: "windows", arch: "x64" })).toBeNull();
  });

  test("breaks a tie by rate id", () => {
    expect(cheapestRow([row("b", 2, "0.2"), row("a", 2, "0.2")], linux)?.rate).toBe("a");
  });
});

describe("leaseCostMicros", () => {
  test("is exact, rounded half-up once", () => {
    const hour = { priceUsd: "0.216", unit: "machine_hour" as const };
    expect(leaseCostMicros("90", hour)).toBe(5400);
    expect(leaseCostMicros("3600", hour)).toBe(216_000);
    expect(leaseCostMicros("0.5", hour)).toBe(30);
    expect(leaseCostMicros("1", { priceUsd: "0.0018", unit: "machine_hour" })).toBe(1);
    expect(leaseCostMicros("1", { priceUsd: "0.00179", unit: "machine_hour" })).toBe(0);
    expect(leaseCostMicros("384", { priceUsd: "0.00011", unit: "machine_second" })).toBe(42_240);
    expect(leaseCostMicros("bad", hour)).toBe(0);
  });

  test("a minute's price, and the sale is the cost until a margin arrives", () => {
    expect(microsPerMinute({ priceUsd: "0.216", unit: "machine_hour" })).toBe(3600);
    expect(sellMicros(5400)).toBe(5400);
  });
});

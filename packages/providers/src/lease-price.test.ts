import { describe, expect, test } from "vitest";
import { cheapestRow } from "./lease-price.ts";
import type { LeaseRow } from "./price-file.ts";

const row = (
  rate: string,
  cpus: number,
  priceUsd: string,
  unit: LeaseRow["unit"] = "machine_hour",
): LeaseRow => ({
  rate,
  item: "machine",
  basis: "fixed",
  priceUsd,
  unit,
  shape: { os: "linux", arch: "x64", cpus, memoryGib: cpus * 4 },
  minimumSeconds: 60,
  incrementSeconds: 1,
  from: null,
  entry: { rate },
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
    expect(cheapestRow(rows, { ...linux, cpus: 3 })).toBe(rows[2]);
    expect(cheapestRow(rows, { ...linux, cpus: 16 })).toBeNull();
    expect(cheapestRow(rows, { os: "windows", arch: "x64" })).toBeNull();
  });

  test("breaks a tie by rate id", () => {
    expect(cheapestRow([row("b", 2, "0.2"), row("a", 2, "0.2")], linux)?.rate).toBe("a");
  });
});

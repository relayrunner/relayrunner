import { describe, expect, test } from "vitest";
import { pickRow, readRows } from "./prices.ts";

const row = (over: Record<string, unknown> = {}) => ({
  rate: "std-4",
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: "0.007",
  shape: { os: "linux", arch: "x64", cpus: 4 },
  ...over,
});

describe("readRows", () => {
  test("reads labels and tier, and leases at the cheapest standard row", () => {
    const { rows, broken } = readRows([
      row({ labels: ["example-4vcpu"] }),
      row({ rate: "flex-4", price_usd: "0.0035", tier: "flex" }),
    ]);
    expect(broken).toEqual([]);
    expect(rows.map((r) => [r.rate, r.tier])).toEqual([
      ["std-4", null],
      ["flex-4", "flex"],
    ]);
    expect(pickRow(rows)?.rate).toBe("std-4");
    expect(pickRow(rows, "flex-4")?.rate).toBe("flex-4");
  });

  test("a malformed labels list or tier breaks the row", () => {
    const { broken } = readRows([row({ labels: "example-4vcpu" }), row({ rate: "b", tier: "" })]);
    expect(broken).toHaveLength(2);
  });
});

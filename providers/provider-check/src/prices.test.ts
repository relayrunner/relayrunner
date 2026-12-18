import { describe, expect, test } from "vitest";
import { pickRow, readRows } from "./prices.ts";

const row = (over: Record<string, unknown> = {}) => ({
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
      row({ price_usd: "0.0035", tier: "flex" }),
    ]);
    expect(broken).toEqual([]);
    expect(rows.map((r) => [r.key, r.tier])).toEqual([
      ["linux-x64-4cpu", null],
      ["linux-x64-4cpu-flex", "flex"],
    ]);
    expect(pickRow(rows)?.key).toBe("linux-x64-4cpu");
    expect(pickRow(rows, "linux-x64-4cpu-flex")?.key).toBe("linux-x64-4cpu-flex");
  });

  test("a malformed labels list or tier breaks the row", () => {
    const { broken } = readRows([row({ labels: "example-4vcpu" }), row({ tier: "" })]);
    expect(broken).toHaveLength(2);
  });
});

describe("readRows identity", () => {
  test("a machine listed twice, or a label on two rows, breaks the row", () => {
    const shape = { os: "linux", arch: "x64", cpus: 4 };
    const base = { item: "machine", basis: "fixed", unit: "machine_minute", price_usd: "0.007" };
    expect(
      readRows([
        { ...base, shape },
        { ...base, shape },
      ]).broken,
    ).toHaveLength(1);
    const two = readRows([
      { ...base, shape, labels: ["a"] },
      { ...base, shape: { ...shape, cpus: 8 }, labels: ["a"] },
    ]);
    expect(two.broken).toHaveLength(1);
    expect(readRows([{ ...base, shape, rate: "x" }]).unrouted).toHaveLength(1);
  });
});

import { describe, expect, test } from "vitest";
import { pickPrice, readPrices } from "./prices.ts";

const price = (over: Record<string, unknown> = {}) => ({
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: "0.007",
  shape: { os: "linux", arch: "x64", cpus: 4 },
  ...over,
});

describe("readPrices", () => {
  test("reads labels and tier, and leases at the cheapest standard price", () => {
    const { listed, broken } = readPrices([
      price({ labels: ["example-4vcpu"] }),
      price({ price_usd: "0.0035", tier: "flex" }),
    ]);
    expect(broken).toEqual([]);
    expect(listed.map((r) => [r.key, r.tier])).toEqual([
      ["linux-x64-4cpu", null],
      ["linux-x64-4cpu-flex", "flex"],
    ]);
    expect(pickPrice(listed)?.key).toBe("linux-x64-4cpu");
    expect(pickPrice(listed, "linux-x64-4cpu-flex")?.key).toBe("linux-x64-4cpu-flex");
  });

  test("a malformed labels list or tier breaks that price", () => {
    const { broken } = readPrices([price({ labels: "example-4vcpu" }), price({ tier: "" })]);
    expect(broken).toHaveLength(2);
  });
});

describe("readPrices identity", () => {
  test("a machine listed twice, or a label on two prices, breaks the file", () => {
    const shape = { os: "linux", arch: "x64", cpus: 4 };
    const base = { item: "machine", basis: "fixed", unit: "machine_minute", price_usd: "0.007" };
    expect(
      readPrices([
        { ...base, shape },
        { ...base, shape },
      ]).broken,
    ).toHaveLength(1);
    const two = readPrices([
      { ...base, shape, labels: ["a"] },
      { ...base, shape: { ...shape, cpus: 8 }, labels: ["a"] },
    ]);
    expect(two.broken).toHaveLength(1);
    expect(readPrices([{ ...base, shape, rate: "x" }]).unrouted).toHaveLength(1);
  });
});

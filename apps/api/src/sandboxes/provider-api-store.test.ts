import { describe, expect, it } from "vitest";
import { priceRowId } from "./provider-api-store.ts";

const entry = {
  rate: "mock-2vcpu-linux",
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: "0.0036",
  shape: { os: "linux", arch: "x64", cpus: 2, memory_gib: 8 },
  minimum_seconds: 60,
  increment_seconds: 1,
};

describe("priceRowId", () => {
  it("is the same for the same row, whatever order its keys are in", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    reordered.shape = { memory_gib: 8, cpus: 2, arch: "x64", os: "linux" };
    expect(await priceRowId("mock", reordered)).toBe(await priceRowId("mock", entry));
    expect(await priceRowId("mock", entry)).toMatch(/^prw_[0-9a-f]{64}$/);
  });

  it("is new for a changed row, or another provider's", async () => {
    const id = await priceRowId("mock", entry);
    expect(await priceRowId("mock", { ...entry, price_usd: "0.004" })).not.toBe(id);
    expect(await priceRowId("mock", { ...entry, from: "2027-01-01" })).not.toBe(id);
    expect(await priceRowId("other", entry)).not.toBe(id);
  });
});

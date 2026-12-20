import { describe, expect, it } from "vitest";
import { listedPriceId } from "./provider-api-store.ts";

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

describe("listedPriceId", () => {
  it("is the same for the same row, whatever order its keys are in", async () => {
    const reordered = Object.fromEntries(Object.entries(entry).reverse());
    reordered.shape = { memory_gib: 8, cpus: 2, arch: "x64", os: "linux" };
    expect(await listedPriceId("mock", reordered)).toBe(await listedPriceId("mock", entry));
    expect(await listedPriceId("mock", entry)).toMatch(/^lpr_[0-9a-f]{64}$/);
  });

  it("is new for a changed row, or another provider's", async () => {
    const id = await listedPriceId("mock", entry);
    expect(await listedPriceId("mock", { ...entry, price_usd: "0.004" })).not.toBe(id);
    expect(await listedPriceId("mock", { ...entry, from: "2027-01-01" })).not.toBe(id);
    expect(await listedPriceId("other", entry)).not.toBe(id);
  });
});

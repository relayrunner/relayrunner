import { describe, expect, test } from "vitest";
import { parsePriceFile } from "./price-file.ts";

const row = (over: Record<string, unknown> = {}) => ({
  rate: "mock-2vcpu-linux",
  item: "machine",
  basis: "fixed",
  unit: "machine_hour",
  price_usd: "0.216",
  size: { os: "linux", arch: "x64", images: ["ubuntu-24.04"], cpus: 2, memory_gib: 8 },
  minimum_seconds: 60,
  increment_seconds: 1,
  ...over,
});
const file = (...prices: unknown[]) => JSON.stringify({ version: 2, prices });

describe("parsePriceFile version 2", () => {
  test("reads hour and second prices as dollars a minute", () => {
    const prices = parsePriceFile(
      "mock",
      file(
        row(),
        row({
          rate: "mock-4vcpu-linux",
          unit: "machine_second",
          price_usd: "0.00011",
          from: "2026-12-20",
        }),
      ),
    );
    expect(prices[0]).toMatchObject({ rate: "mock-2vcpu-linux" });
    expect(prices[0]!.usd).toBeCloseTo(0.0036, 10);
    expect(prices[1]).toMatchObject({ rate: "mock-4vcpu-linux", from: "2026-12-20" });
    expect(prices[1]!.usd).toBeCloseTo(0.0066, 10);
  });

  test("drops a row it can't use, alone", () => {
    const prices = parsePriceFile(
      "mock",
      file(
        row(),
        row({ rate: "mock-4vcpu-linux", x_luxor_tier: "gold" }),
        row({ rate: "mock-4vcpu-linux", item: "egress", unit: "gb" }),
        row({ rate: "mock-4vcpu-linux", minimum_seconds: 600 }),
        row({ rate: "mock-4vcpu-linux", increment_seconds: 3600 }),
        row({ rate: "mock-4vcpu-linux", scope: "customer" }),
        row({ rate: "mock-4vcpu-linux", price_usd: "0", included: "3000" }),
        row({ rate: "unknown-rate" }),
      ),
    );
    expect(prices.map((p) => p.rate)).toEqual(["mock-2vcpu-linux"]);
  });

  test("still rejects a file that isn't a list of rows, or lists a rate twice", () => {
    expect(() => parsePriceFile("mock", JSON.stringify({ version: 2, prices: [] }))).toThrow();
    expect(() => parsePriceFile("mock", file(row(), row()))).toThrow(/twice/);
    expect(() => parsePriceFile("mock", JSON.stringify({ version: 3, prices: [row()] }))).toThrow();
  });

  test("version 1 files are read as before", () => {
    const v1 = JSON.stringify({
      version: 1,
      prices: [{ rate: "mock-2vcpu-linux", per: "runner", usd_per_minute: "0.0036" }],
    });
    expect(parsePriceFile("mock", v1)).toEqual([{ rate: "mock-2vcpu-linux", usd: 0.0036 }]);
  });
});

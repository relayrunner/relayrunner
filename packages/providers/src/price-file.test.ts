import { describe, expect, test } from "vitest";
import { parsePriceFile, priceFileApi, priceFileLeaseRows } from "./price-file.ts";

const row = (over: Record<string, unknown> = {}) => ({
  rate: "mock-2vcpu-linux",
  item: "machine",
  basis: "fixed",
  unit: "machine_hour",
  price_usd: "0.216",
  shape: { os: "linux", arch: "x64", images: ["ubuntu-24.04"], cpus: 2, memory_gib: 8 },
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

describe("priceFileApi", () => {
  const withApi = (api: unknown) => JSON.stringify({ version: 2, api, prices: [row()] });

  test("reads the api block, with the finality deadline within the ceiling", () => {
    expect(
      priceFileApi(
        withApi({
          spec_version: "1.0",
          usage_final_within_seconds: 600,
          max_runtime_seconds: 21600,
        }),
      ),
    ).toEqual({ specVersion: "1.0", finalWithinSeconds: 600, maxRuntimeSeconds: 21600 });
    expect(
      priceFileApi(withApi({ spec_version: "1.2", usage_final_within_seconds: 999_999 })),
    ).toEqual({
      specVersion: "1.2",
      finalWithinSeconds: 86400,
      maxRuntimeSeconds: null,
    });
    expect(priceFileApi(withApi({ spec_version: "1.0", x_later: true }))?.finalWithinSeconds).toBe(
      3600,
    );
  });

  test("is null without a v1 api block", () => {
    expect(priceFileApi(file(row()))).toBeNull();
    expect(priceFileApi(withApi({ spec_version: "2.0" }))).toBeNull();
    expect(priceFileApi("not json")).toBeNull();
  });

  test("a file with an api block still parses its prices", () => {
    expect(parsePriceFile("mock", withApi({ spec_version: "1.0" }))).toHaveLength(1);
    expect(() => parsePriceFile("mock", withApi("nope"))).toThrow(/api/);
  });
});

describe("priceFileLeaseRows", () => {
  test("reads machine rows from the file alone, with their price, shape, terms and entry", () => {
    const entry = row({ rate: "anything-2vcpu" });
    expect(priceFileLeaseRows(file(entry), "2026-12-17")).toEqual([
      {
        rate: "anything-2vcpu",
        item: "machine",
        basis: entry.basis,
        priceUsd: entry.price_usd,
        unit: entry.unit,
        shape: {
          os: "linux",
          arch: "x64",
          cpus: entry.shape.cpus ?? null,
          memoryGib: entry.shape.memory_gib ?? null,
        },
        minimumSeconds: entry.minimum_seconds,
        incrementSeconds: entry.increment_seconds,
        from: null,
        entry,
      },
    ]);
  });

  test("keeps the row in force on the day: a dated row from then replaces the undated one", () => {
    const body = file(
      row({ rate: "a", price_usd: "0.2" }),
      row({ rate: "a", price_usd: "0.3", from: "2026-12-10" }),
      row({ rate: "a", price_usd: "0.4", from: "2026-12-20" }),
    );
    expect(priceFileLeaseRows(body, "2026-12-01")?.map((r) => r.priceUsd)).toEqual(["0.2"]);
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => r.priceUsd)).toEqual(["0.3"]);
    expect(priceFileLeaseRows(body, "2026-12-20")?.map((r) => r.priceUsd)).toEqual(["0.4"]);
  });

  test("leaves out rows it can't use, and is null for a file that isn't version 2", () => {
    const body = file(
      row({ rate: "a" }),
      row({ rate: "b", minimum_seconds: 600 }),
      row({ rate: "c", item: "cpu", unit: "vcpu_hour" }),
    );
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => r.rate)).toEqual(["a"]);
    expect(priceFileLeaseRows(JSON.stringify({ version: 1, prices: [] }), "2026-12-17")).toBeNull();
    expect(priceFileLeaseRows("not json", "2026-12-17")).toBeNull();
  });
});

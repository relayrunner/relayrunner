import { describe, expect, test } from "vitest";
import { parsePriceFile, priceFileApi, priceFileLeaseRows } from "./price-file.ts";

const row = (over: Record<string, unknown> = {}) => ({
  rate: "groundbox-2vcpu",
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: "0.0036",
  shape: { os: "linux", arch: "x64", images: ["ubuntu-24.04"], cpus: 2, memory_gib: 8 },
  minimum_seconds: 60,
  increment_seconds: 1,
  ...over,
});
const file = (...prices: unknown[]) => JSON.stringify({ version: 2, prices });

describe("parsePriceFile version 2", () => {
  test("reads minute and second prices as dollars a minute", () => {
    const prices = parsePriceFile(
      "groundbox",
      file(
        row(),
        row({
          rate: "groundbox-4vcpu",
          unit: "machine_second",
          price_usd: "0.00011",
          from: "2026-12-20",
        }),
      ),
    );
    expect(prices[0]).toMatchObject({ rate: "groundbox-2vcpu" });
    expect(prices[0]!.usd).toBeCloseTo(0.0036, 10);
    expect(prices[1]).toMatchObject({ rate: "groundbox-4vcpu", from: "2026-12-20" });
    expect(prices[1]!.usd).toBeCloseTo(0.0066, 10);
  });

  test("drops a row it can't use, alone", () => {
    const prices = parsePriceFile(
      "groundbox",
      file(
        row(),
        row({ rate: "groundbox-4vcpu", x_luxor_tier: "gold" }),
        row({ rate: "groundbox-4vcpu", item: "egress", unit: "gb" }),
        row({ rate: "groundbox-4vcpu", minimum_seconds: 600 }),
        row({ rate: "groundbox-4vcpu", increment_seconds: 3600 }),
        row({ rate: "groundbox-4vcpu", scope: "customer" }),
        row({ rate: "groundbox-4vcpu", unit: "machine_hour", price_usd: "0.396" }),
        row({ rate: "groundbox-4vcpu", price_usd: "0", included: "3000" }),
        row({ rate: "unknown-rate" }),
      ),
    );
    expect(prices.map((p) => p.rate)).toEqual(["groundbox-2vcpu"]);
  });

  test("still rejects a file that isn't a list of rows, or lists a rate twice", () => {
    expect(() => parsePriceFile("groundbox", JSON.stringify({ version: 2, prices: [] }))).toThrow();
    expect(() => parsePriceFile("groundbox", file(row(), row()))).toThrow(/twice/);
    expect(() =>
      parsePriceFile("groundbox", JSON.stringify({ version: 3, prices: [row()] })),
    ).toThrow();
  });

  test("version 1 files are read as before", () => {
    const v1 = JSON.stringify({
      version: 1,
      prices: [{ rate: "groundbox-2vcpu", per: "runner", usd_per_minute: "0.0036" }],
    });
    expect(parsePriceFile("groundbox", v1)).toEqual([{ rate: "groundbox-2vcpu", usd: 0.0036 }]);
  });
});

describe("parsePriceFile version 2 for a provider listed by label", () => {
  const bs = (rate: string, cpus: number, usd: string, labels: string[]) =>
    row({
      rate,
      labels,
      price_usd: usd,
      shape: { os: "linux", arch: "x64", cpus },
      minimum_seconds: undefined,
      increment_seconds: undefined,
    });

  test("a row's labels price the rate each label parses to, per vCPU when that rate is", () => {
    const body = file(
      bs("bs-linux-2", 2, "0.004", [
        "blacksmith-2vcpu-ubuntu-2404",
        "blacksmith-2vcpu-ubuntu-2204",
      ]),
      bs("bs-linux-4", 4, "0.008", ["blacksmith-4vcpu-ubuntu-2404"]),
    );
    expect(parsePriceFile("blacksmith", body)).toEqual([{ rate: "linux", usd: 0.002 }]);
  });

  test("rows that disagree on a rate in code leave it out", () => {
    const body = file(
      bs("bs-linux-2", 2, "0.004", ["blacksmith-2vcpu-ubuntu-2404"]),
      bs("bs-linux-4", 4, "0.012", ["blacksmith-4vcpu-ubuntu-2404"]),
      bs("bs-arm-2", 2, "0.0025", ["blacksmith-2vcpu-ubuntu-2404-arm"]),
    );
    expect(parsePriceFile("blacksmith", body)).toEqual([{ rate: "arm", usd: 0.00125 }]);
  });

  test("a per-runner rate takes the row's machine price, and a label it can't parse is skipped", () => {
    const body = file(
      row({
        rate: "flex-4vcpu",
        tier: "flex",
        labels: ["groundbox-flex-4vcpu", "groundbox-flex", "groundbox-nope"],
        price_usd: "0.0035",
      }),
    );
    expect(parsePriceFile("groundbox", body)).toEqual([
      { rate: "groundbox-flex-4vcpu", usd: 0.0035 },
    ]);
  });

  test("a row without labels prices its rate id when code has it, as before", () => {
    expect(parsePriceFile("groundbox", file(row()))).toEqual([
      { rate: "groundbox-2vcpu", usd: 0.0036 },
    ]);
    expect(() => parsePriceFile("groundbox", file(row({ rate: "gb-2" })))).toThrow(/no row/);
  });

  test("a dated row's labels price the rate from that day", () => {
    const body = file(
      bs("a", 2, "0.004", ["blacksmith-2vcpu-ubuntu-2404"]),
      bs("a", 2, "0.006", ["blacksmith-2vcpu-ubuntu-2404"]),
    );
    expect(() => parsePriceFile("blacksmith", body)).toThrow(/twice/);
    const dated = file(bs("a", 2, "0.004", ["blacksmith-2vcpu-ubuntu-2404"]), {
      ...bs("a", 2, "0.006", ["blacksmith-2vcpu-ubuntu-2404"]),
      from: "2027-01-01",
    });
    expect(parsePriceFile("blacksmith", dated)).toEqual([
      { rate: "linux", usd: 0.002 },
      { rate: "linux", usd: 0.003, from: "2027-01-01" },
    ]);
  });

  test("drops a row whose labels or tier aren't well formed", () => {
    const body = file(
      row({ labels: "groundbox-2vcpu" }),
      row({ rate: "groundbox-4vcpu", tier: "" }),
    );
    expect(() => parsePriceFile("groundbox", body)).toThrow(/no row/);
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

  test("a Provider API file is read from the file alone, with rates code doesn't know", () => {
    const body = JSON.stringify({
      version: 2,
      api: { spec_version: "1.0" },
      prices: [row({ rate: "mock-2vcpu-linux" })],
    });
    expect(parsePriceFile("mock", body).map((p) => p.rate)).toEqual(["mock-2vcpu-linux"]);
    // Without the api block, the provider is listed by label and its rates must be in code.
    expect(() => parsePriceFile("mock", file(row({ rate: "mock-2vcpu-linux" })))).toThrow(/no row/);
  });

  test("a file with an api block still parses its prices", () => {
    expect(parsePriceFile("groundbox", withApi({ spec_version: "1.0" }))).toHaveLength(1);
    expect(() => parsePriceFile("groundbox", withApi("nope"))).toThrow(/api/);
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
        tier: null,
        minimumSeconds: entry.minimum_seconds,
        incrementSeconds: entry.increment_seconds,
        from: null,
        entry,
      },
    ]);
  });

  test("keeps a row's tier", () => {
    const body = file(row({ rate: "a" }), row({ rate: "b", tier: "flex" }));
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => [r.rate, r.tier])).toEqual([
      ["a", null],
      ["b", "flex"],
    ]);
  });

  test("a row that leaves out its minimum and increment bills per second", () => {
    const { minimum_seconds: _m, increment_seconds: _i, ...entry } = row({ rate: "a" });
    expect(priceFileLeaseRows(file(entry), "2026-12-17")).toMatchObject([
      { rate: "a", minimumSeconds: 0, incrementSeconds: 1 },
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
      row({ rate: "c", item: "cpu", unit: "vcpu_minute" }),
    );
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => r.rate)).toEqual(["a"]);
    expect(priceFileLeaseRows(JSON.stringify({ version: 1, prices: [] }), "2026-12-17")).toBeNull();
    expect(priceFileLeaseRows("not json", "2026-12-17")).toBeNull();
  });
});

import { describe, expect, test } from "vitest";
import { parsePriceFile, priceFileApi, priceFileLeaseRows, rowKey } from "./price-file.ts";

// A 2 vCPU Linux row; `size` makes it another machine.
const row = (over: Record<string, unknown> = {}) => ({
  labels: ["groundbox-2vcpu"],
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: "0.0036",
  shape: { os: "linux", arch: "x64", images: ["ubuntu-24.04"], cpus: 2, memory_gib: 8 },
  minimum_seconds: 60,
  increment_seconds: 1,
  ...over,
});
const size = (cpus: number, over: Record<string, unknown> = {}) =>
  row({
    labels: [`groundbox-${cpus}vcpu`],
    shape: { os: "linux", arch: "x64", cpus, memory_gib: cpus * 4 },
    ...over,
  });
const file = (...prices: unknown[]) => JSON.stringify({ version: 2, prices });
const withApi = (...prices: unknown[]) =>
  JSON.stringify({ version: 2, api: { spec_version: "1.0" }, prices });

describe("rowKey", () => {
  test("names a row by its item, shape and tier", () => {
    expect(rowKey("machine", { os: "linux", arch: "x64", cpus: 4, memory_gib: 16 }, null)).toBe(
      "linux-x64-4cpu-16gib",
    );
    expect(rowKey("machine", { os: "linux", arch: "x64", cpus: 4 }, "flex")).toBe(
      "linux-x64-4cpu-flex",
    );
    expect(rowKey("cpu", { os: "macos", arch: "arm64" }, null)).toBe("cpu-macos-arm64");
  });
});

describe("parsePriceFile version 2", () => {
  test("reads minute and second prices as dollars a minute", () => {
    const prices = parsePriceFile(
      "groundbox",
      withApi(row(), size(4, { unit: "machine_second", price_usd: "0.00011", from: "2026-12-20" })),
    );
    expect(prices[0]).toMatchObject({ rate: "linux-x64-2cpu-8gib" });
    expect(prices[0]!.usd).toBeCloseTo(0.0036, 10);
    expect(prices[1]).toMatchObject({ rate: "linux-x64-4cpu-16gib", from: "2026-12-20" });
    expect(prices[1]!.usd).toBeCloseTo(0.0066, 10);
  });

  test("drops a row it can't use, alone", () => {
    const prices = parsePriceFile(
      "groundbox",
      withApi(
        row(),
        size(4, { rate: "groundbox-4vcpu" }),
        size(8, { item: "egress", unit: "gb" }),
        size(16, { minimum_seconds: 600 }),
        size(32, { increment_seconds: 3600 }),
        size(3, { scope: "customer" }),
        size(5, { unit: "machine_hour", price_usd: "0.396" }),
        size(6, { price_usd: "0", included: "3000" }),
        size(7, { labels: "groundbox-7vcpu" }),
        size(9, { tier: "" }),
      ),
    );
    expect(prices.map((p) => p.rate)).toEqual(["linux-x64-2cpu-8gib"]);
  });

  test("rejects a file that isn't a list of rows, lists a machine twice, or a label on two rows", () => {
    expect(() => parsePriceFile("groundbox", JSON.stringify({ version: 2, prices: [] }))).toThrow();
    expect(() => parsePriceFile("groundbox", withApi(row(), row({ labels: [] })))).toThrow(
      /linux-x64-2cpu-8gib is listed twice/,
    );
    expect(() =>
      parsePriceFile("groundbox", withApi(row(), size(4, { labels: ["groundbox-2vcpu"] }))),
    ).toThrow(/groundbox-2vcpu is on two rows/);
    expect(() =>
      parsePriceFile("groundbox", JSON.stringify({ version: 3, prices: [row()] })),
    ).toThrow();
  });

  test("the same shape with a tier is another machine", () => {
    const prices = parsePriceFile(
      "groundbox",
      withApi(row(), row({ labels: ["groundbox-flex-2vcpu"], tier: "flex", price_usd: "0.002" })),
    );
    expect(prices.map((p) => p.rate)).toEqual(["linux-x64-2cpu-8gib", "linux-x64-2cpu-8gib-flex"]);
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
  const bs = (cpus: number, usd: string, labels: string[], over: Record<string, unknown> = {}) =>
    row({
      labels,
      price_usd: usd,
      shape: { os: "linux", arch: "x64", cpus },
      minimum_seconds: undefined,
      increment_seconds: undefined,
      ...over,
    });

  test("a row's labels price the rate each label parses to, per vCPU when that rate is", () => {
    const body = file(
      bs(2, "0.004", ["blacksmith-2vcpu-ubuntu-2404", "blacksmith-2vcpu-ubuntu-2204"]),
      bs(4, "0.008", ["blacksmith-4vcpu-ubuntu-2404"]),
    );
    expect(parsePriceFile("blacksmith", body)).toEqual([{ rate: "linux", usd: 0.002 }]);
  });

  test("rows that disagree on a rate in code leave it out", () => {
    const body = file(
      bs(2, "0.004", ["blacksmith-2vcpu-ubuntu-2404"]),
      bs(4, "0.012", ["blacksmith-4vcpu-ubuntu-2404"]),
      bs(2, "0.0025", ["blacksmith-2vcpu-ubuntu-2404-arm"], {
        shape: { os: "linux", arch: "arm64", cpus: 2 },
      }),
    );
    expect(parsePriceFile("blacksmith", body)).toEqual([{ rate: "arm", usd: 0.00125 }]);
  });

  test("a per-runner rate takes the row's machine price, and a label it can't parse is skipped", () => {
    const body = file(
      row({
        tier: "flex",
        labels: ["groundbox-flex-4vcpu", "groundbox-flex", "groundbox-nope"],
        price_usd: "0.0035",
      }),
    );
    expect(parsePriceFile("groundbox", body)).toEqual([
      { rate: "groundbox-flex-4vcpu", usd: 0.0035 },
    ]);
  });

  test("a row without labels prices no label job", () => {
    expect(() => parsePriceFile("groundbox", file(row({ labels: undefined })))).toThrow(/no row/);
  });

  test("a dated row's labels price the rate from that day", () => {
    const dated = file(
      bs(2, "0.004", ["blacksmith-2vcpu-ubuntu-2404"]),
      bs(2, "0.006", ["blacksmith-2vcpu-ubuntu-2404"], { from: "2027-01-01" }),
    );
    expect(parsePriceFile("blacksmith", dated)).toEqual([
      { rate: "linux", usd: 0.002 },
      { rate: "linux", usd: 0.003, from: "2027-01-01" },
    ]);
  });
});

describe("priceFileApi", () => {
  const api = (block: unknown) => JSON.stringify({ version: 2, api: block, prices: [row()] });

  test("reads the api block, with the finality deadline within the ceiling", () => {
    expect(
      priceFileApi(
        api({
          spec_version: "1.0",
          usage_final_within_seconds: 600,
          max_runtime_seconds: 21600,
        }),
      ),
    ).toEqual({ specVersion: "1.0", finalWithinSeconds: 600, maxRuntimeSeconds: 21600 });
    expect(priceFileApi(api({ spec_version: "1.2", usage_final_within_seconds: 999_999 }))).toEqual(
      {
        specVersion: "1.2",
        finalWithinSeconds: 86400,
        maxRuntimeSeconds: null,
      },
    );
    expect(priceFileApi(api({ spec_version: "1.0", x_later: true }))?.finalWithinSeconds).toBe(
      3600,
    );
  });

  test("is null without a v1 api block", () => {
    expect(priceFileApi(file(row()))).toBeNull();
    expect(priceFileApi(api({ spec_version: "2.0" }))).toBeNull();
    expect(priceFileApi("not json")).toBeNull();
  });

  test("a Provider API file is priced from the file alone, by row key", () => {
    const body = withApi(row({ labels: undefined }));
    expect(parsePriceFile("mock", body).map((p) => p.rate)).toEqual(["linux-x64-2cpu-8gib"]);
    // Without the api block, the provider is listed by label and its labels must be in code.
    expect(() => parsePriceFile("mock", file(row()))).toThrow(/no row/);
  });

  test("a bad api block rejects the file", () => {
    expect(() => parsePriceFile("groundbox", api("nope"))).toThrow(/api/);
  });
});

describe("priceFileLeaseRows", () => {
  test("reads machine rows from the file alone, with their price, shape, terms and entry", () => {
    const entry = row();
    expect(priceFileLeaseRows(file(entry), "2026-12-17")).toEqual([
      {
        rate: "linux-x64-2cpu-8gib",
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
    const body = file(row(), row({ labels: [], tier: "flex" }));
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => [r.rate, r.tier])).toEqual([
      ["linux-x64-2cpu-8gib", null],
      ["linux-x64-2cpu-8gib-flex", "flex"],
    ]);
  });

  test("a row that leaves out its minimum and increment bills per second", () => {
    const { minimum_seconds: _m, increment_seconds: _i, ...entry } = row();
    expect(priceFileLeaseRows(file(entry), "2026-12-17")).toMatchObject([
      { rate: "linux-x64-2cpu-8gib", minimumSeconds: 0, incrementSeconds: 1 },
    ]);
  });

  test("keeps the row in force on the day: a dated row from then replaces the undated one", () => {
    const body = file(
      row({ price_usd: "0.2" }),
      row({ price_usd: "0.3", from: "2026-12-10" }),
      row({ price_usd: "0.4", from: "2026-12-20" }),
    );
    expect(priceFileLeaseRows(body, "2026-12-01")?.map((r) => r.priceUsd)).toEqual(["0.2"]);
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => r.priceUsd)).toEqual(["0.3"]);
    expect(priceFileLeaseRows(body, "2026-12-20")?.map((r) => r.priceUsd)).toEqual(["0.4"]);
  });

  test("leaves out rows it can't use, and is null for a file that isn't version 2", () => {
    const body = file(
      row(),
      size(4, { minimum_seconds: 600 }),
      size(8, { item: "cpu", unit: "vcpu_minute" }),
    );
    expect(priceFileLeaseRows(body, "2026-12-17")?.map((r) => r.rate)).toEqual([
      "linux-x64-2cpu-8gib",
    ]);
    expect(priceFileLeaseRows(JSON.stringify({ version: 1, prices: [] }), "2026-12-17")).toBeNull();
    expect(priceFileLeaseRows("not json", "2026-12-17")).toBeNull();
  });
});

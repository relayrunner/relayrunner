import { describe, expect, test } from "vitest";
import { CATALOG, CATALOG_IDS, priceFileOf } from "@relayrunner/provider-catalog";
import {
  catalogListedPrices,
  type ListedPrice,
  listedLabelFor,
  listedLabelRate,
  listedRatePrices,
  listedPrices,
  machinePricesOf,
  parsePriceFile,
  priceFileApi,
  priceFileExample,
  priceKey,
  pricesAt,
  type StoredPrice,
  type StoredPriceFile,
  withListedPrices,
} from "./price-file.ts";
import { BASE_BOOK, dayMs, listRate, ratePrices } from "./prices.ts";
import { cheapestFit } from "./lease-price.ts";

// The machine prices a file lists on `day`, stored from one read: null when it isn't version 2 or
// is broken.
function machinePrices(body: string, day: string) {
  let listed: ListedPrice[] | null;
  try {
    listed = listedPrices(body);
  } catch {
    return null;
  }
  if (listed === null) return null;
  const stored = listed.map((price) => ({ price, firstReadAt: 0, lastReadAt: 0 }));
  return machinePricesOf(pricesAt(stored, 0, dayMs(day)));
}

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

describe("priceKey", () => {
  test("names a row by its item, shape and tier", () => {
    expect(priceKey("machine", { os: "linux", arch: "x64", cpus: 4, memory_gib: 16 }, null)).toBe(
      "linux-x64-4cpu-16gib",
    );
    expect(priceKey("machine", { os: "linux", arch: "x64", cpus: 4 }, "flex")).toBe(
      "linux-x64-4cpu-flex",
    );
    expect(priceKey("cpu", { os: "macos", arch: "arm64" }, null)).toBe("cpu-macos-arm64");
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
    ).toThrow(/groundbox-2vcpu is on two prices/);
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

  test("a version 1 file may name a rate by its runs-on label", () => {
    const v1 = JSON.stringify({
      version: 1,
      prices: [{ rate: "groundbox-macos-6vcpu", per: "runner", usd_per_minute: "0.025" }],
    });
    expect(parsePriceFile("groundbox", v1)).toEqual([{ rate: "macos-6vcpu", usd: 0.025 }]);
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
  test("reads its prices by key, as listed prices, not onto the rates in code", () => {
    const body = file(
      row({ labels: ["blacksmith-2vcpu-ubuntu-2404"], price_usd: "0.004" }),
      row({ tier: "flex", labels: ["groundbox-nope"], price_usd: "0.002" }),
    );
    expect(parsePriceFile("blacksmith", body).map((price) => price.rate)).toEqual([
      "linux-x64-2cpu-8gib",
      "linux-x64-2cpu-8gib-flex",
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
  });

  test("a bad api block rejects the file", () => {
    expect(() => parsePriceFile("groundbox", api("nope"))).toThrow(/api/);
  });
});

describe("machine prices in force", () => {
  test("reads machine rows from the file alone, with their price, shape, terms and entry", () => {
    const entry = row();
    expect(machinePrices(file(entry), "2026-12-17")).toEqual([
      {
        key: "linux-x64-2cpu-8gib",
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
    expect(machinePrices(body, "2026-12-17")?.map((r) => [r.key, r.tier])).toEqual([
      ["linux-x64-2cpu-8gib", null],
      ["linux-x64-2cpu-8gib-flex", "flex"],
    ]);
  });

  test("a row that leaves out its minimum and increment bills per second", () => {
    const { minimum_seconds: _m, increment_seconds: _i, ...entry } = row();
    expect(machinePrices(file(entry), "2026-12-17")).toMatchObject([
      { key: "linux-x64-2cpu-8gib", minimumSeconds: 0, incrementSeconds: 1 },
    ]);
  });

  test("keeps the row in force on the day: a dated row from then replaces the undated one", () => {
    const body = file(
      row({ price_usd: "0.2" }),
      row({ price_usd: "0.3", from: "2026-12-10" }),
      row({ price_usd: "0.4", from: "2026-12-20" }),
    );
    expect(machinePrices(body, "2026-12-01")?.map((r) => r.priceUsd)).toEqual(["0.2"]);
    expect(machinePrices(body, "2026-12-17")?.map((r) => r.priceUsd)).toEqual(["0.3"]);
    expect(machinePrices(body, "2026-12-20")?.map((r) => r.priceUsd)).toEqual(["0.4"]);
  });

  test("leaves out rows it can't use, and is null for a file that isn't version 2", () => {
    const body = file(
      row(),
      size(4, { minimum_seconds: 600 }),
      size(8, { item: "cpu", unit: "vcpu_minute" }),
    );
    expect(machinePrices(body, "2026-12-17")?.map((r) => r.key)).toEqual(["linux-x64-2cpu-8gib"]);
    expect(machinePrices(JSON.stringify({ version: 1, prices: [] }), "2026-12-17")).toBeNull();
    expect(machinePrices("not json", "2026-12-17")).toBeNull();
  });
});

describe("stored prices", () => {
  const listed = (entry: Record<string, unknown>) => listedPrices(file(entry))![0]!;
  const stored = (price: ListedPrice, firstReadAt: number, lastReadAt: number): StoredPrice => ({
    price,
    firstReadAt,
    lastReadAt,
  });

  test("prices a time at the last read before it, and the earliest read before any", () => {
    const old = stored(listed(row({ price_usd: "0.2" })), 10, 20);
    const kept = stored(listed(size(4)), 10, 30);
    const now = stored(listed(row({ price_usd: "0.3" })), 30, 30);
    const at = (time: number) =>
      pricesAt([old, kept, now], 30, time)
        .map((price) => price.priceUsd)
        .sort();
    expect(at(5)).toEqual([kept.price.priceUsd, "0.2"].sort());
    expect(at(25)).toEqual([kept.price.priceUsd, "0.2"].sort());
    expect(at(31)).toEqual([kept.price.priceUsd, "0.3"].sort());
  });

  test("a last read that listed nothing usable has nothing in force", () => {
    expect(pricesAt([stored(listed(row()), 10, 10)], 20, 25)).toEqual([]);
  });

  describe("listedLabelRate", () => {
    const linux = (cpus: number, usd: string, extra: Record<string, unknown> = {}) =>
      listed(
        row({
          price_usd: usd,
          labels: [],
          shape: { os: "linux", arch: "x64", cpus, memory_gib: cpus * 4 },
          ...extra,
        }),
      );

    test("prices a label the file names", () => {
      const named = linux(4, "0.5", { labels: ["Blacksmith-4vcpu-ubuntu-2204"] });
      expect(listedLabelRate([named], "blacksmith", "blacksmith-4vcpu-ubuntu-2204")).toBeCloseTo(
        named.usdPerMinute,
      );
    });

    test("prices a label it doesn't name at the standard price of the machine the label names", () => {
      const prices = [linux(2, "0.1"), linux(4, "0.2"), linux(4, "0.05", { tier: "flex" })];
      expect(listedLabelRate(prices, "blacksmith", "blacksmith-4vcpu-ubuntu-2404")).toBeCloseTo(
        prices[1]!.usdPerMinute,
      );
    });

    test("leaves a label unpriced when the file lists neither it nor its machine", () => {
      expect(listedLabelRate([linux(2, "0.1")], "blacksmith", "blacksmith-8vcpu-ubuntu-2404")).toBe(
        null,
      );
    });
  });

  test("a book prices a provider with a stored file from it alone, and the rest from code", () => {
    const label = "blacksmith-4vcpu-ubuntu-2404";
    const price = listed(row({ labels: [label] }));
    const book = withListedPrices(
      BASE_BOOK,
      new Map([
        ["blacksmith", { readAt: 10, prices: [stored(price, 10, 10)], source: "provider" }],
      ]),
    );
    expect(listRate(book, "blacksmith", label, 20)).toBeCloseTo(price.usdPerMinute);
    expect(listRate(book, "blacksmith", "blacksmith-16vcpu-ubuntu-2404", 20)).toBe(null);
    expect(listRate(book, "depot", "depot-ubuntu-24.04-4", 20)).toBe(
      listRate(BASE_BOOK, "depot", "depot-ubuntu-24.04-4", 20),
    );
    expect(book.changes).toContain(10);
  });
});

describe("listedLabelFor", () => {
  const listed = (entry: Record<string, unknown>) => listedPrices(file(entry))![0]!;
  const machine = (os: string, arch: string, cpus: number, usd: string, more = {}) =>
    listed(
      row({
        price_usd: usd,
        shape: { os, arch, cpus },
        labels: [`l-${os}-${arch}-${cpus}`],
        ...more,
      }),
    );

  test("picks the cheapest standard machine of the platform with enough vCPUs", () => {
    const prices = [
      machine("linux", "x64", 2, "0.01"),
      machine("linux", "x64", 4, "0.02"),
      machine("linux", "x64", 8, "0.04"),
      machine("linux", "x64", 4, "0.005", { tier: "spot", labels: ["spot"] }),
      machine("linux", "arm64", 4, "0.001"),
      machine("macos", "arm64", 6, "0.1"),
    ];
    expect(listedLabelFor(prices, "linux", 3)).toBe("l-linux-x64-4");
    expect(listedLabelFor(prices, "arm", 2)).toBe("l-linux-arm64-4");
    expect(listedLabelFor(prices, "macos", 1)).toBe("l-macos-arm64-6");
    expect(listedLabelFor(prices, "linux", 16)).toBe(null);
    expect(listedLabelFor(prices, "windows", 2)).toBe(null);
  });
});

describe("priceFileExample", () => {
  test("fills a version 2 file with the provider's own labels and shapes", () => {
    const file = priceFileExample("groundbox", [
      { rate: "groundbox-4vcpu-arm", per: "runner", history: [{ usd: 0.005, from: "2026-11-21" }] },
    ]);
    expect(file.version).toBe(2);
    expect(file.prices).toEqual([
      {
        labels: ["groundbox-4vcpu-arm"],
        item: "machine",
        basis: "fixed",
        unit: "machine_minute",
        price_usd: "0.005",
        shape: expect.objectContaining({ os: "linux", arch: "arm64", cpus: 4 }),
      },
    ]);
    expect(listedPrices(JSON.stringify(file))).toHaveLength(1);
  });

  test("falls back to sample prices that parse", () => {
    const file = priceFileExample("groundbox", []);
    expect(file.prices[0]!.labels).toEqual(["example-4vcpu-ubuntu-2404"]);
    expect(listedPrices(JSON.stringify(file))).toHaveLength(2);
  });
});

describe("listedRatePrices", () => {
  test("lists each machine the last read lists, with every price read for it", () => {
    const listed = (entry: Record<string, unknown>) => listedPrices(file(entry))![0]!;
    const day = (d: string) => dayMs(d) + 6 * 3_600_000;
    const old = listed(row({ price_usd: "0.002" }));
    const now = listed(row({ price_usd: "0.003" }));
    const next = listed(row({ price_usd: "0.004", from: "2027-01-01" }));
    const gone = listed(size(4));
    const prices = listedRatePrices({
      readAt: day("2026-12-19"),
      source: "provider",
      prices: [
        { price: old, firstReadAt: day("2026-12-10"), lastReadAt: day("2026-12-18") },
        { price: now, firstReadAt: day("2026-12-19"), lastReadAt: day("2026-12-19") },
        { price: next, firstReadAt: day("2026-12-19"), lastReadAt: day("2026-12-19") },
        { price: gone, firstReadAt: day("2026-12-10"), lastReadAt: day("2026-12-18") },
      ],
    });
    expect(prices).toEqual([
      {
        rate: "linux-x64-2cpu-8gib",
        per: "runner",
        history: [
          { usd: 0.002, from: "2026-12-10" },
          { usd: 0.003, from: "2026-12-19" },
          { usd: 0.004, from: "2027-01-01" },
        ],
      },
    ]);
  });
});

describe("our own copy of a price file", () => {
  const copies = CATALOG_IDS.filter((id) => CATALOG[id].prices);
  // The copy as the daily check stores it, read once.
  const catalogPriceFile = (id: string): StoredPriceFile | null => {
    const listed = catalogListedPrices(id);
    return listed
      ? {
          readAt: 0,
          prices: listed.map((price) => ({ price, firstReadAt: 0, lastReadAt: 0 })),
          source: "catalog",
        }
      : null;
  };

  test.each(copies)("%s's prices.json reads as a price file, every price kept", (id) => {
    const file = priceFileOf(CATALOG[id].prices!)!;
    expect(listedPrices(JSON.stringify(file))).toHaveLength((file.prices as unknown[]).length);
    expect(catalogPriceFile(id)?.prices).toHaveLength((file.prices as unknown[]).length);
  });

  test("keeps the machines Ubicloud only leases off its price pages, not from leases", () => {
    const stored = catalogPriceFile("ubicloud")!;
    const vms = machinePricesOf(stored.prices.map(({ price }) => price));
    expect(vms.map(({ shape }) => shape.cpus)).toEqual([2, 4, 8, 16, 30, 60]);
    const pages = [listedRatePrices(stored), ratePrices(BASE_BOOK, "ubicloud")];
    for (const page of pages) expect(page.map(({ per }) => per)).toEqual(["vcpu", "vcpu"]);
  });

  test.each(copies)("%s's copy prices each rate as the book does", (id) => {
    const at = Date.parse("2026-12-29T12:00:00Z");
    const file = catalogPriceFile(id)!;
    const listed = pricesAt(file.prices, file.readAt, at);
    for (const { rate, labels } of (
      CATALOG[id].prices as { prices: { rate: string; labels?: string[] }[] }
    ).prices)
      for (const label of labels ?? []) {
        const price = listed.find((each) => each.labels.includes(label));
        expect(price?.usdPerMinute, `${rate} ${label}`).toBeCloseTo(
          BASE_BOOK.usd(id, rate, at)!,
          10,
        );
      }
  });

  test("a provider with no prices.json has no copy", () => {
    expect(catalogPriceFile("runs-on")).toBe(null);
    expect(catalogPriceFile("cloudflare")).toBe(null);
  });

  test("Boat and Groundbox leases are priced from the copy", () => {
    const at = Date.parse("2026-12-19T12:00:00Z");
    const lease = (
      id: string,
      want: { os: string; arch: string; cpus: number; memoryGib: number },
    ) => {
      const file = catalogPriceFile(id)!;
      return cheapestFit(machinePricesOf(pricesAt(file.prices, file.readAt, at)), want);
    };
    expect(lease("boat", { os: "linux", arch: "x64", cpus: 4, memoryGib: 8 })).toMatchObject({
      priceUsd: "0.0035",
      unit: "machine_minute",
    });
    // Flex costs less but waits for room, so a lease gets the standard machine.
    expect(lease("groundbox", { os: "linux", arch: "x64", cpus: 4, memoryGib: 16 })).toMatchObject({
      key: "linux-x64-4cpu-16gib",
      priceUsd: "0.007",
    });
    expect(lease("groundbox", { os: "linux", arch: "x64", cpus: 64, memoryGib: 1 })).toBe(null);
  });
});

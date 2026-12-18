import { parsePriceFile, PRICE_SOURCES, type PriceSource } from "@relayrunner/providers";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../../env.ts";
import { checkPrices } from "./price-check.ts";
import { createDb } from "../../db/index.ts";
import { forgetPriceBook, readPriceBook } from "./prices.ts";
import { forgetCatalog } from "../catalog/provider-catalog.ts";
import * as testing from "../../testing.ts";

const source = (provider: string) => PRICE_SOURCES.find((s) => s.provider === provider)!;

// Trimmed copies of each page, at the prices in BASE_PRICES.
const PAGES: Record<string, string> = {
  blacksmith: [
    '<span id="base-price" class="architecture_pricing">$0.004</span>',
    '<span id="arm-price" class="architecture_pricing">$0.0025</span>',
    '<span id="win-price" class="architecture_pricing">$0.008</span>',
    '<span id="mac-price" class="architecture_pricing">$0.08</span>',
  ].join("\n"),
  depot: [
    "| Label | CPUs | Memory | Disk | Cache | Price per minute | Multiplier |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| `depot-ubuntu-24.04`    | 2    | 8 GB   | 100 GB    | 2GB | $0.006 | 1x |",
    "| `depot-ubuntu-24.04-4`  | 4    | 16 GB  | 130 GB    | 4GB | $0.012 | 2x |",
    "| `depot-ubuntu-24.04-arm` | 2   | 8 GB   | 100 GB    | 2GB | $0.006 | 1x |",
    "| `depot-windows-2025`    | 2    | 8 GB   | 100 GB    | $0.008 | 2x |",
    "| `depot-macos-26`        | 8    | 24 GB  | 400 GB    | 2 GB | $0.08 |",
    "| `depot-macos-15`        | 7    | 24 GB  | 400 GB    | 2 GB | $0.08 |",
  ].join("\n"),
  warpbuild: JSON.stringify({
    runners: [
      {
        runner_type: "warp-ubuntu-latest-x64-4x",
        per_minute_usd: 0.008,
        platform: "linux-x64",
        vcpu: 4,
      },
      {
        runner_type: "warp-ubuntu-latest-x64-2x",
        per_minute_usd: 0.004,
        platform: "linux-x64",
        vcpu: 2,
      },
      {
        runner_type: "warp-ubuntu-latest-arm64-2x",
        per_minute_usd: 0.003,
        platform: "linux-arm64",
        vcpu: 2,
      },
      {
        runner_type: "warp-ubuntu-2604-arm64-6x-xfast",
        per_minute_usd: 0.08,
        platform: "linux-arm64",
        vcpu: 6,
      },
      {
        runner_type: "warp-ubuntu-latest-x64-2x-xfast",
        per_minute_usd: 0.006,
        platform: "linux-x64",
        vcpu: 4,
      },
      {
        runner_type: "warp-ubuntu-latest-x64-16x-xfast",
        per_minute_usd: 0.048,
        platform: "linux-x64",
        vcpu: 26,
      },
      {
        runner_type: "warp-windows-latest-x64-4x",
        per_minute_usd: 0.016,
        platform: "windows",
        vcpu: 4,
      },
      {
        runner_type: "warp-macos-latest-arm64-6x",
        per_minute_usd: 0.08,
        platform: "macos",
        vcpu: 6,
      },
    ],
  }),
  ubicloud: [
    "- { id: a, resource_type: GitHubRunnerMinutes, resource_family: standard-2, location: global, unit_price: 0.0012500000, billed_by: amount, active_from: 2026-09-01T00:00:00Z, byoc: false }",
    "- { id: b, resource_type: GitHubRunnerMinutes, resource_family: standard-2-arm, location: global, unit_price: 0.0012500000, billed_by: amount, active_from: 2026-09-01T00:00:00Z, byoc: false }",
    "- { id: c, resource_type: GitHubRunnerMinutes, resource_family: premium-2, location: global, unit_price: 0.0020000000, billed_by: amount, active_from: 2026-09-01T00:00:00Z, byoc: false }",
    "- { id: d, resource_type: GitHubRunnerMinutes, resource_family: standard-2, location: global, unit_price: 0.0008000000, billed_by: amount, active_from: 2023-01-01T00:00:00Z, byoc: false }",
    "- { id: e, resource_type: GitHubRunnerMinutes, resource_family: standard-2, location: global, unit_price: 0.0010000000, billed_by: amount, active_from: 2026-05-01T00:00:00Z, byoc: false }",
    "- { id: f, resource_type: GitHubRunnerMinutes, resource_family: premium-2, location: global, unit_price: 0.0016000000, billed_by: amount, active_from: 2025-05-01T00:00:00Z, byoc: false }",
    "- { id: g, resource_type: GitHubRunnerMinutes, resource_family: standard-2, location: global, unit_price: 0.0050000000, billed_by: amount, active_from: 2026-09-01T00:00:00Z, byoc: true }",
  ].join("\n"),
  boat: [
    "## Runners",
    "| Size | Use |",
    "| - | - |",
    "| `small` | **\\$9.99** a month |",
    "## Cost",
    "| Size | Per minute | CPU | RAM |",
    "| - | - | - | - |",
    "| `small` | **\\$0.00175** | 2 vCPU | 4 GB |",
    "| `default` | **\\$0.0035** | 4 vCPU | 8 GB |",
    "| `large` (\\$100+ plan) | **\\$0.007** | 8 vCPU | 16 GB |",
    "| `xlarge` (\\$250+ plan) | **\\$0.01944** | 16 vCPU | 32 GB |",
  ].join("\n"),
  github: [
    "| Operating system | SKU | Per-minute rate (USD) |",
    "| --- | --- | --- |",
    "| Linux 1-core (x64)     | `actions_linux_slim`  | $0.002 |",
    "| Linux 2-core (x64)     | `actions_linux`       | $0.006 |",
    "| Linux 2-core (arm64)   | `actions_linux_arm`   | $0.005 |",
    "| Windows 2-core (x64)   | `actions_windows`     | $0.010 |",
    "| Windows 2-core (arm64) | `actions_windows_arm` | $0.010 |",
    "| macOS 3-core or 4-core | `actions_macos`       | $0.062 |",
    "| Linux 8-core          | `linux_8_core`          | $0.022 |",
    "| Linux 2-core          | `linux_2_core_arm`      | $0.005 |",
    "| Windows 2-core        | `windows_2_core_arm`    | $0.008 |",
    "| Windows 16-core       | `windows_16_core_arm`   | $0.050 |",
    "| Linux 4-core          | `linux_4_core_gpu`      | $0.052 |",
    "| macOS 5-core (M2 Pro) | `macos_xl`              | $0.102 |",
  ].join("\n"),
};

describe("price sources", () => {
  test("read the prices off each page", () => {
    expect(source("blacksmith").parse(PAGES.blacksmith!)).toEqual([
      { rate: "linux", usd: 0.002 },
      { rate: "arm", usd: 0.00125 },
      { rate: "windows", usd: 0.004 },
      { rate: "macos", usd: 0.08 / 6 },
    ]);
    expect(source("depot").parse(PAGES.depot!)).toEqual([
      { rate: "linux", usd: 0.003 },
      { rate: "arm", usd: 0.003 },
      { rate: "windows", usd: 0.004 },
      { rate: "macos", usd: 0.01 },
    ]);
    expect(source("warpbuild").parse(PAGES.warpbuild!)).toEqual([
      { rate: "linux", usd: 0.002 },
      { rate: "arm", usd: 0.0015 },
      { rate: "xfast", usd: 0.08 / 6 },
      { rate: "xfast-x64-2x", usd: 0.006 },
      { rate: "xfast-x64-16x", usd: 0.048 },
      { rate: "windows", usd: 0.004 },
      { rate: "macos", usd: 0.08 / 6 },
    ]);
    expect(source("ubicloud").parse(PAGES.ubicloud!)).toEqual([
      { rate: "standard", usd: 0.000625, from: "2026-09-01" },
      { rate: "premium", usd: 0.001, from: "2026-09-01" },
      { rate: "standard", usd: 0.0004, from: "2023-01-01" },
      { rate: "standard", usd: 0.0005, from: "2026-05-01" },
      { rate: "premium", usd: 0.0008, from: "2025-05-01" },
    ]);
    expect(source("boat").parse(PAGES.boat!)).toEqual([
      { rate: "boat-small", usd: 0.00175 },
      { rate: "boat", usd: 0.0035 },
      { rate: "boat-large", usd: 0.007 },
      { rate: "boat-xlarge", usd: 0.01944 },
    ]);
    const github = source("github").parse(PAGES.github!);
    expect(github).toContainEqual({ rate: "linux-2-core", usd: 0.006 });
    // Larger runners, by SKU; their 2-core rows don't replace the standard runners' prices.
    expect(github).toEqual(
      expect.arrayContaining([
        { rate: "linux-8-core", usd: 0.022 },
        { rate: "windows-arm-16-core", usd: 0.05 },
        { rate: "linux-4-core-gpu", usd: 0.052 },
        { rate: "macos-xl", usd: 0.102 },
      ]),
    );
    expect(github.filter((p) => p.rate === "windows-arm-2-core")).toEqual([
      { rate: "windows-arm-2-core", usd: 0.01 },
    ]);
    // The 2-core larger runners are read under rates of their own.
    expect(github).toEqual(
      expect.arrayContaining([
        { rate: "linux-arm-2-core-larger", usd: 0.005 },
        { rate: "windows-arm-2-core-larger", usd: 0.008 },
      ]),
    );
  });

  test("throw when a page no longer looks as expected", () => {
    for (const s of PRICE_SOURCES)
      expect(() => s.parse("<html>Pricing</html>"), s.provider).toThrow();
  });
});

// A price file holding these prices.
const file = (prices: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, prices, ...extra });

describe("price files", () => {
  test("read each price, and leave out rates RelayRunner doesn't have", () => {
    expect(
      parsePriceFile(
        "groundbox",
        file([
          { rate: "groundbox-4vcpu", per: "runner", usd_per_minute: "0.007", from: "2026-12-01" },
          { rate: "macos", per: "runner", usd_per_minute: "0.05" },
          { rate: "groundbox-64vcpu", per: "runner", usd_per_minute: "0.1" },
        ]),
      ),
    ).toEqual([
      { rate: "groundbox-4vcpu", usd: 0.007, from: "2026-12-01" },
      { rate: "macos", usd: 0.05 },
    ]);
  });

  test("reject the whole file on anything out of place", () => {
    const linux = { rate: "linux", per: "vcpu", usd_per_minute: "0.002" };
    const bad: [string, string][] = [
      ["not json", "not JSON"],
      [JSON.stringify({ version: 3, prices: [linux] }), "only versions 1 and 2 are supported"],
      [file([]), "at least one price"],
      [file([linux], { currency: "USD" }), 'unknown field "currency"'],
      [file([{ ...linux, note: "hi" }]), 'unknown field "note"'],
      [file([{ ...linux, usd_per_minute: 0.002 }]), "decimal string"],
      [file([{ ...linux, from: "Dec 1" }]), "from must be a day"],
      [file([{ ...linux, per: "runner" }]), "priced per vcpu, not per runner"],
      [file([linux, linux]), "listed twice"],
      [file([{ ...linux, usd_per_minute: "2" }]), "unlikely price"],
    ];
    for (const [body, error] of bad)
      expect(() => parsePriceFile("blacksmith", body), body).toThrow(error);
  });
});

describe("checkPrices", () => {
  let env: Env;
  const send = vi.fn();

  beforeAll(async () => {
    env = {
      ...(await testing.createTestEnv()),
      OPERATOR_ALERT_EMAIL: "ops@example.com",
      EMAIL: { send } as unknown as SendEmail,
    };
  });

  beforeEach(async () => {
    send.mockReset();
    forgetPriceBook();
    await env.DB.prepare("delete from price_finding").run();
    await env.DB.prepare("delete from price_check").run();
    await env.DB.prepare("delete from provider_price").run();
    await env.DB.prepare("delete from provider").run();
    await env.DB.prepare("delete from lease_price").run();
    await env.DB.prepare("delete from provider_listed_price").run();
    forgetCatalog();
  });

  const fetcher =
    (pages: Record<string, string | null>, files: Record<string, string> = {}) =>
    async (url: RequestInfo | URL): Promise<Response> => {
      if (Object.hasOwn(files, String(url))) return new Response(files[String(url)]);
      const s = PRICE_SOURCES.find((s: PriceSource) => s.url === String(url))!;
      const page = pages[s.provider];
      return page == null ? new Response("gone", { status: 404 }) : new Response(page);
    };

  const now = new Date("2026-11-20T06:00:00Z");
  const pendingRows = async () =>
    (
      await env.DB.prepare(
        'select provider, rate, usd, effective_from as "from" from price_finding order by provider, rate',
      ).all()
    ).results;

  test("records nothing when every price matches", async () => {
    const results = await checkPrices(env, now, fetcher(PAGES));
    expect(results.every((r) => r.error === null && r.found.length === 0)).toBe(true);
    expect(await pendingRows()).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  test("holds a changed price for approval and emails once", async () => {
    const changed = {
      ...PAGES,
      depot: PAGES.depot!.replace("| $0.006 | 1x |", "| $0.007 | 1x |"),
    };
    await checkPrices(env, now, fetcher(changed));
    expect(await pendingRows()).toEqual([
      { provider: "depot", rate: "linux", usd: 0.0035, from: "2026-11-20" },
    ]);
    // Findings don't price jobs.
    expect((await readPriceBook(createDb(env.DB))).usd("depot", "linux", now.getTime())).toBe(
      0.003,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].subject).toBe("[prices] 1 price changed");

    // The next day the same price is already waiting.
    await checkPrices(env, new Date("2026-11-21T06:00:00Z"), fetcher(changed));
    expect(await pendingRows()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("doesn't raise a dismissed price again", async () => {
    const changed = { ...PAGES, github: PAGES.github!.replace("$0.062", "$0.07") };
    await checkPrices(env, now, fetcher(changed));
    await env.DB.prepare("update price_finding set dismissed_at = 1").run();
    const [github] = await checkPrices(
      env,
      new Date("2026-11-21T06:00:00Z"),
      fetcher(changed),
    ).then((results) => results.filter((r) => r.provider === "github"));
    expect(github!.found).toEqual([]);
  });

  test("records a new dated price on its own day", async () => {
    const changed = {
      ...PAGES,
      ubicloud: `${PAGES.ubicloud}\n- { id: h, resource_type: GitHubRunnerMinutes, resource_family: premium-2, location: global, unit_price: 0.0030000000, billed_by: amount, active_from: 2026-12-01T00:00:00Z, byoc: false }`,
    };
    await checkPrices(env, now, fetcher(changed));
    expect(await pendingRows()).toEqual([
      { provider: "ubicloud", rate: "premium", usd: 0.0015, from: "2026-12-01" },
    ]);
  });

  test("notes a page that stops reading, emailing only the first time", async () => {
    const broken = { ...PAGES, blacksmith: null };
    const results = await checkPrices(env, now, fetcher(broken));
    expect(results.find((r) => r.provider === "blacksmith")!.error).toBe("answered 404");
    const check = await env.DB.prepare(
      "select error from price_check where provider = 'blacksmith'",
    ).first();
    expect(check).toEqual({ error: "answered 404" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].subject).toBe("[prices] Blacksmith's prices stopped reading");

    await checkPrices(env, new Date("2026-11-21T06:00:00Z"), fetcher(broken));
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("says once when a page that stopped reading reads again", async () => {
    await checkPrices(env, now, fetcher({ ...PAGES, blacksmith: null }));
    send.mockReset();
    await checkPrices(env, new Date("2026-11-21T06:00:00Z"), fetcher(PAGES));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].subject).toBe("Re: [prices] Blacksmith's prices stopped reading");
    await checkPrices(env, new Date("2026-11-22T06:00:00Z"), fetcher(PAGES));
    expect(send).toHaveBeenCalledTimes(1);
  });

  describe("from a provider's price file", () => {
    const url = "https://groundbox.example/.well-known/runner-prices.json";
    const setPriceUrl = async (provider: string, status = "live") => {
      await env.DB.prepare(
        "insert into provider (id, name, summary, labels, prefixes, status, price_url, updated_by, updated_at) values (?, ?, '', '', '[]', ?, ?, 'ops', 0)",
      )
        .bind(provider, provider, status, url)
        .run();
      forgetCatalog();
    };
    // Groundbox prices each runner whole.
    const priceFile = (prices: { rate: string; usd: string; from?: string }[]) =>
      file(
        prices.map(({ rate, usd, from }) => ({ rate, per: "runner", usd_per_minute: usd, from })),
      );

    test("keeps a hidden provider's unreadable file out of the email", async () => {
      await setPriceUrl("mock", "hidden");
      const results = await checkPrices(
        env,
        now,
        fetcher(PAGES, { [url]: JSON.stringify({ version: 3, prices: [] }) }),
        "mock",
      );
      expect(results[0]!.error).toContain("only versions 1 and 2 are supported");
      expect(send).not.toHaveBeenCalled();
    });

    test("applies a change from today on, and holds a big jump or a backdated one", async () => {
      await setPriceUrl("groundbox");
      const results = await checkPrices(
        env,
        now,
        fetcher(PAGES, {
          [url]: priceFile([
            { rate: "groundbox-4vcpu", usd: "0.0075", from: "2026-12-01" },
            // Ten times today's price: a typo until someone looks.
            { rate: "groundbox-8vcpu", usd: "0.055" },
            // Already priced jobs don't change on their own.
            { rate: "groundbox-2vcpu", usd: "0.004", from: "2026-11-01" },
            // Matches: nothing to do.
            { rate: "macos", usd: "0.05" },
          ]),
        }),
      );
      const groundbox = results.find((r) => r.provider === "groundbox")!;
      expect(groundbox.applied.map(({ rate, usd }) => ({ rate, usd }))).toEqual([
        { rate: "groundbox-4vcpu", usd: 0.0075 },
      ]);
      expect(await pendingRows()).toEqual([
        { provider: "groundbox", rate: "groundbox-2vcpu", usd: 0.004, from: "2026-11-01" },
        { provider: "groundbox", rate: "groundbox-8vcpu", usd: 0.055, from: "2026-11-20" },
      ]);
      const book = await readPriceBook(createDb(env.DB));
      expect(book.usd("groundbox", "groundbox-4vcpu", Date.parse("2026-12-01"))).toBe(0.0075);
      expect(book.usd("groundbox", "groundbox-4vcpu", now.getTime())).toBe(0.006);
      expect(await env.DB.prepare("select created_by, source from provider_price").first()).toEqual(
        { created_by: "price file", source: url },
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0].subject).toBe("[prices] 3 prices changed");

      // The provider changes the coming price again before it starts: its newest one wins.
      await checkPrices(
        env,
        new Date("2026-11-21T06:00:00Z"),
        fetcher(PAGES, {
          [url]: priceFile([{ rate: "groundbox-4vcpu", usd: "0.008", from: "2026-12-01" }]),
        }),
      );
      expect(
        (await readPriceBook(createDb(env.DB))).usd(
          "groundbox",
          "groundbox-4vcpu",
          Date.parse("2026-12-01"),
        ),
      ).toBe(0.008);
    });

    test("drops the current price once the file's dated one starts", async () => {
      await setPriceUrl("groundbox");
      // The file keeps the price it announced the change next to (BASE_PRICES has both).
      const both = priceFile([
        { rate: "groundbox-2vcpu", usd: "0.003" },
        { rate: "groundbox-2vcpu", usd: "0.0035", from: "2026-12-01" },
      ]);
      for (const day of ["2026-11-30", "2026-12-01", "2026-12-02"]) {
        const [groundbox] = await checkPrices(
          env,
          new Date(`${day}T06:30:00Z`),
          fetcher(PAGES, { [url]: both }),
          "groundbox",
        );
        expect(groundbox, day).toMatchObject({ error: null, found: [], applied: [] });
      }
      expect(await pendingRows()).toEqual([]);
      const book = await readPriceBook(createDb(env.DB));
      expect(book.usd("groundbox", "groundbox-2vcpu", Date.parse("2026-12-02"))).toBe(0.0035);
    });

    test("reads the file in place of the provider's page", async () => {
      await setPriceUrl("depot");
      // Depot's page would read fine; its file says one price changed.
      const results = await checkPrices(
        env,
        now,
        fetcher(
          { ...PAGES, depot: null },
          {
            [url]: file([{ rate: "linux", per: "vcpu", usd_per_minute: "0.0032" }]),
          },
        ),
      );
      const depot = results.filter((r) => r.provider === "depot");
      expect(depot).toHaveLength(1);
      expect(depot[0]!.error).toBeNull();
      expect(depot[0]!.applied.map(({ rate, usd }) => ({ rate, usd }))).toEqual([
        { rate: "linux", usd: 0.0032 },
      ]);
    });

    describe("version 2 listed prices", () => {
      const price = (cpus: number, usd: string, tier?: string) => ({
        item: "machine",
        basis: "fixed",
        unit: "machine_minute",
        price_usd: usd,
        shape: { os: "linux", arch: "x64", cpus, memory_gib: cpus * 4 },
        ...(tier ? { tier } : {}),
      });
      const v2 = (...prices: unknown[]) =>
        JSON.stringify({ version: 2, api: { spec_version: "1.0" }, prices });
      const inForce = async (provider: string) =>
        (
          await env.DB.prepare(
            `select p.price_key, p.tier, p.price_usd from provider_listed_price p
             join price_check c on c.provider = p.provider and c.prices_read_at = p.last_read_at
             where p.provider = ? order by p.price_key`,
          )
            .bind(provider)
            .all()
        ).results;
      const history = async () =>
        (
          await env.DB.prepare(
            "select price_usd, first_read_at, last_read_at from provider_listed_price order by first_read_at, price_usd",
          ).all()
        ).results;
      const day = (d: string) => new Date(`${d}T06:00:00Z`);

      test("stores each read's prices, keeps the ones that left the file, and keeps what a failed read had", async () => {
        await setPriceUrl("mock", "hidden");
        const check = (body: string | null, at: Date) =>
          checkPrices(
            env,
            at,
            body === null
              ? async () => new Response("gone", { status: 503 })
              : fetcher(PAGES, { [url]: body }),
            "mock",
          );

        const [first] = await check(
          v2(price(2, "0.0036"), price(4, "0.0066"), price(4, "0.0033", "flex")),
          day("2026-12-18"),
        );
        expect(first!.error).toBeNull();
        expect(await inForce("mock")).toEqual([
          { price_key: "linux-x64-2cpu-8gib", tier: null, price_usd: "0.0036" },
          { price_key: "linux-x64-4cpu-16gib", tier: null, price_usd: "0.0066" },
          { price_key: "linux-x64-4cpu-16gib-flex", tier: "flex", price_usd: "0.0033" },
        ]);

        // The 4 vCPU price changes and flex leaves: a new listed price, and the old ones stay as
        // history.
        await check(v2(price(2, "0.0036"), price(4, "0.007")), day("2026-12-19"));
        expect(await inForce("mock")).toEqual([
          { price_key: "linux-x64-2cpu-8gib", tier: null, price_usd: "0.0036" },
          { price_key: "linux-x64-4cpu-16gib", tier: null, price_usd: "0.007" },
        ]);
        const d18 = day("2026-12-18").getTime();
        const d19 = day("2026-12-19").getTime();
        expect(await history()).toEqual([
          { price_usd: "0.0033", first_read_at: d18, last_read_at: d18 },
          { price_usd: "0.0036", first_read_at: d18, last_read_at: d19 },
          { price_usd: "0.0066", first_read_at: d18, last_read_at: d18 },
          { price_usd: "0.007", first_read_at: d19, last_read_at: d19 },
        ]);

        // A file that can't be read keeps the prices last read in force.
        const [failed] = await check(null, day("2026-12-20"));
        expect(failed!.error).toBe("answered 503");
        expect(await inForce("mock")).toHaveLength(2);

        // A broken file stores nothing and keeps them too.
        await check(v2(price(2, "0.0036"), price(2, "0.004")), day("2026-12-21"));
        expect(await inForce("mock")).toHaveLength(2);

        // A file that went back to version 1 has no prices in force.
        await check(
          file([{ rate: "x", per: "runner", usd_per_minute: "0.01" }]),
          day("2026-12-22"),
        );
        expect(await inForce("mock")).toEqual([]);
      });

      test("stores a label provider's prices even when none maps onto a rate in code", async () => {
        await setPriceUrl("groundbox");
        const body = JSON.stringify({
          version: 2,
          prices: [{ ...price(2, "0.0036"), labels: ["groundbox-nope"] }],
        });
        const [groundbox] = await checkPrices(
          env,
          now,
          fetcher(PAGES, { [url]: body }),
          "groundbox",
        );
        expect(groundbox!.error).toBe("no price RelayRunner can use");
        expect(await inForce("groundbox")).toEqual([
          { price_key: "linux-x64-2cpu-8gib", tier: null, price_usd: "0.0036" },
        ]);
      });
    });

    test("ignores a broken file and says why", async () => {
      await setPriceUrl("groundbox");
      const results = await checkPrices(
        env,
        now,
        fetcher(PAGES, { [url]: file([{ rate: "macos" }]) }),
      );
      const groundbox = results.find((r) => r.provider === "groundbox")!;
      expect(groundbox.error).toBe('prices[0]: per must be "vcpu" or "runner"');
      expect(groundbox.applied).toEqual([]);
    });
  });
});

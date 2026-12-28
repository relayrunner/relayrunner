import { beforeEach, describe, expect, test } from "vitest";
import { createDb } from "../../db/index.ts";
import { providerApiTerms, providerLeasePrice } from "../compute/provider-api.ts";
import { createTestEnv } from "../../testing.ts";
import { checkPrices } from "./price-check.ts";
import {
  applyHeldRead,
  providerLabelForSize,
  readStoredPriceFiles,
  unpricedLabels,
} from "./listed-prices.ts";
import { BASE_CATALOG } from "@relayrunner/providers/catalog";
import { forgetCatalog } from "../catalog/provider-catalog.ts";
import { loadPriceBook, forgetPriceBook } from "./prices.ts";
import { listRate } from "@relayrunner/providers";

const env = await createTestEnv();
const db = createDb(env.DB);
const URL = "https://prices.example.com/runner-prices.json";
const day = (d: string) => new Date(`${d}T06:00:00Z`);
const fetchFails: typeof fetch = async () => new Response("", { status: 503 });

const price = (cpus: number, usd: string, over: Record<string, unknown> = {}) => ({
  item: "machine",
  basis: "fixed",
  unit: "machine_minute",
  price_usd: usd,
  shape: { os: "linux", arch: "x64", cpus, memory_gib: cpus * 4 },
  ...over,
});

async function setPriceUrl(provider: string) {
  await env.DB.prepare(
    "insert into provider (id, name, summary, labels, prefixes, status, price_url, updated_by, updated_at) values (?, ?, '', '', '[]', 'hidden', ?, 'ops', 0) on conflict (id) do update set price_url = excluded.price_url",
  )
    .bind(provider, provider, URL)
    .run();
  forgetCatalog();
}

async function sync(provider: string, body: unknown, at: Date) {
  await setPriceUrl(provider);
  await checkPrices(
    env,
    at,
    async () => new Response(typeof body === "string" ? body : JSON.stringify(body)),
    provider,
  );
  forgetPriceBook();
}

beforeEach(async () => {
  await env.DB.prepare("delete from price_check").run();
  await env.DB.prepare("delete from price_finding").run();
  await env.DB.prepare("delete from lease_price").run();
  await env.DB.prepare("delete from provider_listed_price").run();
  await env.DB.prepare("delete from provider").run();
  forgetPriceBook();
});

describe("Provider API leases", () => {
  const want = { os: "linux", arch: "x64", cpus: 2, memoryGib: 4 };

  test("price at the cheapest stored machine that fits, as listed when the lease asks", async () => {
    await sync(
      "mock",
      { version: 2, api: { spec_version: "1.0" }, prices: [price(2, "0.004"), price(4, "0.003")] },
      day("2026-12-18"),
    );
    await sync(
      "mock",
      { version: 2, api: { spec_version: "1.0" }, prices: [price(2, "0.002"), price(4, "0.003")] },
      day("2026-12-19"),
    );
    const at = (d: string) => day(d).getTime() + 3_600_000;
    const before = await providerLeasePrice(db, "mock", want, at("2026-12-18"));
    const after = await providerLeasePrice(db, "mock", want, at("2026-12-19"));
    expect(before && "price" in before && before.price.priceUsd).toBe("0.003");
    expect(after && "price" in after && after.price.priceUsd).toBe("0.002");
    expect(await providerLeasePrice(db, "mock", { ...want, cpus: 64 }, at("2026-12-19"))).toEqual({
      misfit: true,
    });
  });

  test("have no price without a stored version 2 file", async () => {
    expect(await providerLeasePrice(db, "mock", want, Date.now())).toBe(null);
    await sync("mock", { version: 1, prices: [] }, day("2026-12-18"));
    expect(await providerLeasePrice(db, "mock", want, Date.now())).toBe(null);
  });

  test("price from our own copy of the file when the provider publishes no version 2 file", async () => {
    // Nothing is priced until the check has stored our copy.
    expect(await providerLeasePrice(db, "boat", want, Date.now())).toBe(null);
    // Boat publishes no price file: its leases are priced from providers/catalog/boat/prices.json,
    // as the check stores it.
    await checkPrices(env, day("2026-12-18"), fetchFails, "boat");
    const boat = await providerLeasePrice(db, "boat", want, Date.now());
    expect(boat && "price" in boat && boat.price).toMatchObject({
      key: "linux-x64-2cpu-4gib",
      priceUsd: "0.00175",
    });
    // Groundbox's file is version 1, which prices no machine, so our copy stands in for it.
    await sync(
      "groundbox",
      {
        version: 1,
        prices: [{ rate: "groundbox-2vcpu", per: "runner", usd_per_minute: "0.0035" }],
      },
      day("2026-12-18"),
    );
    const groundbox = await providerLeasePrice(
      db,
      "groundbox",
      { ...want, memoryGib: 8 },
      day("2026-12-19").getTime(),
    );
    expect(groundbox && "price" in groundbox && groundbox.price.priceUsd).toBe("0.0035");
  });

  test("a version 2 file of the provider's own wins over our copy, even when nothing fits", async () => {
    await sync("groundbox", { version: 2, prices: [price(2, "0.001")] }, day("2026-12-18"));
    const at = day("2026-12-19").getTime();
    const two = await providerLeasePrice(db, "groundbox", { ...want, memoryGib: 8 }, at);
    expect(two && "price" in two && two.price.priceUsd).toBe("0.001");
    expect(await providerLeasePrice(db, "groundbox", { ...want, cpus: 4 }, at)).toEqual({
      misfit: true,
    });
  });

  test("store our copy only while the provider has no version 2 file of its own in force", async () => {
    const copy = async () =>
      (await readStoredPriceFiles(db, "groundbox", { withCopies: true })).get("groundbox")?.source;
    await checkPrices(env, day("2026-12-17"), fetchFails, "groundbox");
    expect(await copy()).toBe("catalog");
    await sync("groundbox", { version: 2, prices: [price(2, "0.004")] }, day("2026-12-18"));
    expect(await copy()).toBe("provider");
    // Its own file failing to read keeps its own prices in force, as any failed read does.
    await checkPrices(env, day("2026-12-19"), fetchFails, "groundbox");
    expect(await copy()).toBe("provider");
    // Back on version 1, our copy stands in again.
    const v1 = {
      version: 1,
      prices: [{ rate: "groundbox-2vcpu", per: "runner", usd_per_minute: "0.0035" }],
    };
    await sync("groundbox", v1, day("2026-12-20"));
    expect(await copy()).toBe("catalog");
  });

  test("leave our copies out of everything but lease pricing, so label jobs keep the book", async () => {
    await checkPrices(env, day("2026-12-18"), fetchFails);
    const all = await readStoredPriceFiles(db, undefined, { withCopies: true });
    expect(all.get("blacksmith")?.source).toBe("catalog");
    expect(all.get("namespace")?.source).toBe("catalog");
    expect((await readStoredPriceFiles(db)).size).toBe(0);
    const book = await loadPriceBook(db);
    expect(listRate(book, "blacksmith", "blacksmith-4vcpu-ubuntu-2404", Date.now())).toBeCloseTo(
      0.008,
      10,
    );
  });

  test("read the file's api block as the check stored it, and keep it through a failed read", async () => {
    expect(await providerApiTerms(db, "mock")).toBe(null);
    await sync(
      "mock",
      {
        version: 2,
        api: { spec_version: "1.0", usage_final_within_seconds: 600 },
        prices: [price(2, "0.004")],
      },
      day("2026-12-18"),
    );
    const terms = { specVersion: "1.0", finalWithinSeconds: 600, maxRuntimeSeconds: null };
    expect(await providerApiTerms(db, "mock")).toEqual(terms);
    await checkPrices(
      env,
      day("2026-12-19"),
      async () => new Response("", { status: 503 }),
      "mock",
    );
    expect(await providerApiTerms(db, "mock")).toEqual(terms);
  });
});

describe("label jobs", () => {
  const label = "groundbox-4vcpu";

  test("price from the provider's stored file once it has one, by label or by machine", async () => {
    const before = listRate(await loadPriceBook(db), "groundbox", label);
    expect(before).not.toBe(null);
    await sync(
      "groundbox",
      {
        version: 2,
        prices: [price(2, "0.01", { labels: ["groundbox-2vcpu"] }), price(4, "0.05")],
      },
      day("2026-12-18"),
    );
    const book = await loadPriceBook(db);
    expect(listRate(book, "groundbox", "groundbox-2vcpu")).toBeCloseTo(0.01);
    // Not named in the file, but its machine is listed.
    expect(listRate(book, "groundbox", label)).toBeCloseTo(0.05);
    // Neither named nor its machine listed: unpriced, not priced from code.
    expect(listRate(book, "groundbox", "groundbox-16vcpu")).toBe(null);
  });
});

describe("the 2x guard", () => {
  const want = { os: "linux", arch: "x64", cpus: 2, memoryGib: 4 };
  const file = (usd: string) => ({
    version: 2,
    api: { spec_version: "1.0" },
    prices: [price(2, usd), price(4, "0.03")],
  });
  const leasePrice = async (at: number) => {
    const read = await providerLeasePrice(db, "mock", want, at);
    return read && "price" in read ? read.price.priceUsd : null;
  };
  const findings = async () =>
    (
      await env.DB.prepare(
        "select rate, usd, listed_price_id is not null as listed from price_finding order by found_at",
      ).all()
    ).results;

  test("holds a read where a price moved more than 2x until an operator approves it", async () => {
    await sync("mock", file("0.004"), day("2026-12-18"));
    // 5x: likely a typo. The whole read waits, and the prices last read stay in force.
    await sync("mock", file("0.02"), day("2026-12-19"));
    const d20 = day("2026-12-20").getTime();
    expect(await leasePrice(d20)).toBe("0.004");
    expect(await findings()).toEqual([{ rate: "linux-x64-2cpu-8gib", usd: 0.02, listed: 1 }]);
    // Read again the next day: still held, and not raised twice.
    await sync("mock", file("0.02"), day("2026-12-20"));
    expect(await findings()).toHaveLength(1);
    expect(await leasePrice(d20)).toBe("0.004");

    expect(await applyHeldRead(db, "mock")).toBe(true);
    expect(await leasePrice(day("2026-12-21").getTime())).toBe("0.02");
    // A lease asked for before the held read went in force keeps the price then.
    expect(await leasePrice(day("2026-12-19").getTime() + 3_600_000)).toBe("0.004");
    expect(await findings()).toEqual([]);
    expect(await applyHeldRead(db, "mock")).toBe(false);
  });

  test("a read that passes clears a held one", async () => {
    await sync("mock", file("0.004"), day("2026-12-18"));
    await sync("mock", file("0.02"), day("2026-12-19"));
    await sync("mock", file("0.005"), day("2026-12-20"));
    expect(await leasePrice(day("2026-12-21").getTime())).toBe("0.005");
    expect(await applyHeldRead(db, "mock")).toBe(false);
  });
});

describe("unpricedLabels", () => {
  test("lists the labels jobs asked a label provider for that its stored file doesn't price", async () => {
    const now = day("2026-12-19");
    await sync(
      "groundbox",
      { version: 2, prices: [price(2, "0.01", { labels: ["groundbox-2vcpu"] }), price(4, "0.05")] },
      day("2026-12-18"),
    );
    await env.DB.prepare(
      "insert into github_installation (id, account_id, account_login, account_type, created_at, updated_at) values (1, 1, 'org', 'Organization', 0, 0) on conflict do nothing",
    ).run();
    await env.DB.prepare("delete from job_timing").run();
    const job = (id: number, labels: string[], completedAt: number) =>
      env.DB.prepare(
        "insert into job_timing (id, installation_id, repository_id, repository_full_name, run_id, run_attempt, name, labels, conclusion, completed_at, created_at, updated_at) values (?, 1, 1, 'org/app', 1, 1, 'test', ?, 'success', ?, 0, 0)",
      )
        .bind(id, JSON.stringify(labels), completedAt)
        .run();
    const hour = 3_600_000;
    await job(1, ["groundbox-2vcpu"], now.getTime() - hour);
    await job(2, ["groundbox-4vcpu"], now.getTime() - hour);
    await job(3, ["groundbox-16vcpu"], now.getTime() - hour);
    await job(4, ["groundbox-32vcpu"], now.getTime() - 30 * hour);
    await job(5, ["ubuntu-latest"], now.getTime() - hour);
    expect(await unpricedLabels(db, BASE_CATALOG, now)).toEqual([
      { provider: "groundbox", labels: ["groundbox-16vcpu"] },
    ]);
  });
});

describe("evaluations", () => {
  test("run a provider with a stored file on a label it lists", async () => {
    await sync(
      "groundbox",
      { version: 2, prices: [price(4, "0.02", { labels: ["groundbox-listed-4"] })] },
      day("2026-12-18"),
    );
    const files = await readStoredPriceFiles(db);
    expect(providerLabelForSize(files, "groundbox", 2)).toBe("groundbox-listed-4");
    expect(providerLabelForSize(files, "groundbox", 8)).toBe(null);
    expect(providerLabelForSize(files, "depot", 4)).toBe("depot-ubuntu-24.04-4");
  });
});

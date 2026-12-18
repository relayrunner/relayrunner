import { beforeEach, describe, expect, test } from "vitest";
import { createDb } from "../../db/index.ts";
import { providerApiTerms, providerLeasePrice } from "../../sandboxes/provider-api.ts";
import { createTestEnv } from "../../testing.ts";
import { checkPrices } from "./price-check.ts";
import { forgetCatalog } from "../catalog/provider-catalog.ts";
import { loadPriceBook, forgetPriceBook } from "./prices.ts";
import { listRate } from "@relayrunner/providers";

const env = await createTestEnv();
const db = createDb(env.DB);
const URL = "https://prices.example.com/runner-prices.json";
const day = (d: string) => new Date(`${d}T06:00:00Z`);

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
    "insert or replace into provider (id, name, summary, labels, prefixes, status, price_url, updated_by, updated_at) values (?, ?, '', '', '[]', 'hidden', ?, 'ops', 0)",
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
  await env.DB.prepare("delete from provider_price").run();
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

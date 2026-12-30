// The book from what the daily check stored prices every rate and every runs-on label exactly as the
// book from the code did, on every day since prices started counting. fixtures/prod-runs-on-labels.json
// (test data only) holds the provider labels jobs ran on in production through Dec 20, 2026, less ones that name a customer.
import {
  BASE_BOOK,
  catalogListedPrices,
  dayMs,
  listRate,
  pricesAt,
  type ProviderId,
  RATES,
  type StoredPriceFile,
  withListedPrices,
} from "@relayrunner/providers";
import { CATALOG_IDS } from "@relayrunner/provider-catalog";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb } from "../../db/index.ts";
import { createTestEnv } from "../../testing.ts";
import { checkPrices } from "./price-check.ts";
import { forgetPriceBook, readPriceBook } from "./prices.ts";
import LABELS from "./fixtures/prod-runs-on-labels.json" with { type: "json" };

const env = await createTestEnv();
const db = createDb(env.DB);
const fetchFails: typeof fetch = async () => new Response("", { status: 503 });

// Every day from Nov 1, 2026 to Jan 31, 2027, at noon.
const DAYS = Array.from(
  { length: 92 },
  (_, i) => dayMs("2026-11-01") + i * 86_400_000 + 43_200_000,
);

const providerLabels = Object.entries(LABELS as Record<string, string[]>).flatMap(
  ([provider, labels]) => labels.map((label) => [provider as ProviderId, label] as const),
);

describe("the book from our stored copies", () => {
  beforeAll(async () => {
    // The check stores our copy for every provider without a version 2 file of its own.
    await checkPrices(env, new Date("2026-12-20T06:30:00Z"), fetchFails);
    forgetPriceBook();
  });

  test("stored a copy for every provider with one", async () => {
    const { results } = await env.DB.prepare(
      "select provider from price_check where prices_source = 'catalog' order by provider",
    ).all<{ provider: string }>();
    expect(results.map((row) => row.provider)).toEqual(
      ["github", "pcplace", ...CATALOG_IDS].filter((id) => catalogListedPrices(id)).toSorted(),
    );
  });

  test("prices every rate as the book from code, on every day", async () => {
    const book = await readPriceBook(db);
    const differ: string[] = [];
    for (const [provider, rates] of Object.entries(RATES))
      for (const rate of Object.keys(rates))
        for (const at of DAYS)
          if (book.usd(provider, rate, at) !== BASE_BOOK.usd(provider, rate, at))
            differ.push(`${provider} ${rate} ${new Date(at).toISOString().slice(0, 10)}`);
    expect(differ).toEqual([]);
    expect(book.changes).toEqual(BASE_BOOK.changes);
  });

  test("prices every label jobs ran on as the book from code, on every day", async () => {
    const book = await readPriceBook(db);
    const differ = providerLabels.flatMap(([provider, label]) =>
      DAYS.some(
        (at) => listRate(book, provider, label, at) !== listRate(BASE_BOOK, provider, label, at),
      )
        ? [`${provider} ${label}`]
        : [],
    );
    expect(differ).toEqual([]);
  });
});

describe("a provider's own version 2 file, listing what our copy lists", () => {
  // As if each provider published our copy itself: its labels price from the file alone.
  const own = (provider: string): StoredPriceFile => ({
    readAt: 0,
    source: "provider",
    prices: catalogListedPrices(provider)!.map((price) => ({
      price,
      firstReadAt: 0,
      lastReadAt: 0,
    })),
  });

  test("prices every label jobs ran on as our copy does", () => {
    const providers = [...new Set(providerLabels.map(([provider]) => provider))].filter((id) =>
      catalogListedPrices(id),
    );
    const book = withListedPrices(BASE_BOOK, new Map(providers.map((id) => [id, own(id)])));
    const at = dayMs("2026-12-20") + 43_200_000;
    const differ = providerLabels.flatMap(([provider, label]) => {
      const fromFile = listRate(book, provider, label, at);
      const fromCode = listRate(BASE_BOOK, provider, label, at);
      return fromFile === fromCode ||
        (fromFile !== null && fromCode !== null && Math.abs(fromFile - fromCode) < 1e-12)
        ? []
        : [`${provider} ${label}: ${fromFile} vs ${fromCode}`];
    });
    expect(differ).toEqual([]);
    // Unused here, but the same prices a lease would read.
    expect(pricesAt(own("boat").prices, 0, at).length).toBeGreaterThan(0);
  });
});

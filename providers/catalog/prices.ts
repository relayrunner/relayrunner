// Reading a provider's prices.json, whichever of its two forms it takes: prices by rate, or our own
// version 2 price file (a copy, in the format providers publish, that stands in when they don't).
import type { ListedPricesManifest, PricesManifest } from "./schema/schema.ts";

/** A prices.json price as the price book holds it: USD a minute of its rate, from a day. */
export interface CatalogBookPrice {
  rate: string;
  /** USD a minute, per vCPU or per runner as the rate is. */
  usd: number;
  from: string;
}

const isListed = (prices: PricesManifest): prices is ListedPricesManifest =>
  "version" in prices && prices.version === 2;

// Seconds in each unit a version 2 copy may price in.
const UNIT_SECONDS = { machine_minute: 60, machine_second: 1 } as const;

/** Each rate prices.json prices, and whether a minute of it is per vCPU or per runner. */
export function ratesOf(prices: PricesManifest): Record<string, "vcpu" | "runner"> {
  if (!isListed(prices)) return prices.rates;
  // A version 2 copy prices whole machines only.
  return Object.fromEntries(prices.prices.map(({ rate }) => [rate, "runner" as const]));
}

/** prices.json's prices as book rows, a minute each, per vCPU where a rate is quoted for `forVcpus`. */
export function bookPricesOf(prices: PricesManifest): CatalogBookPrice[] {
  if (isListed(prices))
    return prices.prices.map(({ rate, price_usd, unit, from }) => ({
      rate,
      usd: (Number(price_usd) * 60) / UNIT_SECONDS[unit],
      from,
    }));
  return prices.prices.map(({ rate, usd, usdPerHour, forVcpus, from }) => {
    const minute = usd ?? usdPerHour! / 60;
    return { rate, usd: forVcpus ? minute / forVcpus : minute, from };
  });
}

/**
 * The version 2 price file prices.json stands for, as a provider would publish it: our own fields
 * (`rate`, `source`, `note`) left out. Null when prices.json is by rate.
 */
export function priceFileOf(prices: PricesManifest): Record<string, unknown> | null {
  if (!isListed(prices)) return null;
  const { $schema: _schema, prices: list, ...file } = prices;
  return {
    ...file,
    prices: list.map(({ rate: _rate, source: _source, note: _note, ...price }) => price),
  };
}

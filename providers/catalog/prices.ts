// Reading a provider's prices.json: our own copy of its price file, in the version 2 format
// providers publish, that stands in when they don't publish one.
import type { PricesManifest } from "./schema/schema.ts";

/** A prices.json price as the price book holds it: USD a minute of its rate, from a day. */
export interface CatalogBookPrice {
  rate: string;
  /** USD a minute, per vCPU or per runner as the rate is. */
  usd: number;
  from: string;
}

// Seconds in each unit our copy may price in.
const UNIT_SECONDS: Record<PricesManifest["prices"][number]["unit"], number> = {
  machine_minute: 60,
  machine_second: 1,
  vcpu_minute: 60,
  vcpu_second: 1,
};

/**
 * Whether a price is only for the machines RelayRunner leases (adapter.ts), not a runner customers
 * reach by its label: a machine without labels, in a list whose other prices have them.
 */
export const leaseOnly = (
  price: { item: string; labels?: readonly string[] },
  list: readonly { labels?: readonly string[] }[],
) => price.item === "machine" && !price.labels?.length && list.some((each) => each.labels?.length);

/**
 * Each rate prices.json prices, and whether a minute of it is per vCPU or per runner. Lease-only
 * prices are left out: no label is priced at them, and provider pages would show them as runners.
 */
export const ratesOf = ({ prices }: PricesManifest): Record<string, "vcpu" | "runner"> =>
  Object.fromEntries(
    prices
      .filter((price) => !leaseOnly(price, prices))
      .map(({ rate, item }) => [rate, item === "cpu" ? "vcpu" : "runner"] as const),
  );

/** prices.json's prices as book rows: USD a minute, per vCPU for a `cpu` price. */
export const bookPricesOf = ({ prices }: PricesManifest): CatalogBookPrice[] =>
  prices
    .filter((price) => !leaseOnly(price, prices))
    .map(({ rate, price_usd, unit, from }) => ({
      rate,
      // A minute's price as written, so 0.015 stays 0.015 rather than (0.015 * 60) / 60.
      usd: UNIT_SECONDS[unit] === 60 ? Number(price_usd) : Number(price_usd) * 60,
      from,
    }));

/**
 * The version 2 price file prices.json stands for, as a provider would publish it: our own fields
 * (`rate`, `source`, `note`) left out.
 */
export function priceFileOf(prices: PricesManifest): Record<string, unknown> {
  const { $schema: _schema, prices: list, ...file } = prices;
  return {
    ...file,
    prices: list.map(({ rate: _rate, source: _source, note: _note, ...price }) => price),
  };
}

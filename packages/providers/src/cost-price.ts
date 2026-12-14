// What RelayRunner pays a partner provider for a minute of its runner. Every purchase takes its price
// from costPrice, beside sellPrice (what a user pays), so the two can differ in one place each when
// a margin or a negotiated partner price arrives.
import { BASE_BOOK, dayMs, isDay, rateUnit } from "./prices.ts";

/** What RelayRunner pays for a rate, in millionths of a US dollar a minute. */
export interface CostPrice {
  microsPerMinute: number;
}

/**
 * The price RelayRunner pays for a minute of `rate` on `day` (a UTC day, YYYY-MM-DD): for now the
 * provider's list price in code (BASE_PRICES), the same as sellPrice, so there's no margin yet.
 * Null for a rate without a list price, or one priced per vCPU, since a provider's usage is per
 * runner.
 */
export function costPrice(provider: string, rate: string, day: string): CostPrice | null {
  if (!isDay(day) || rateUnit(provider, rate) !== "runner") return null;
  const usd = BASE_BOOK.usd(provider, rate, dayMs(day));
  return usd === null ? null : { microsPerMinute: Math.round(usd * 1_000_000) };
}

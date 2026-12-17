// What a user pays for a minute of a partner provider's runner. Every charge takes its price from
// sellPrice, so a margin can change what users pay in this one place later.
import { BASE_BOOK, dayMs, isDay, rateUnit } from "./prices.ts";

/** What a user pays for a rate, in millionths of a US dollar, like balance_credit.amount_micros. */
export interface SellPrice {
  microsPerMinute: number;
}

/**
 * The price a user pays for a minute of `rate` on `day` (a UTC day, YYYY-MM-DD): the provider's
 * list price in code (BASE_PRICES). Rows operators record and price files don't change it. Null
 * for a rate without a list price, or one priced per vCPU, since a provider's usage is per runner.
 *
 * @public REL-15's receipts charge with it.
 */
export function sellPrice(provider: string, rate: string, day: string): SellPrice | null {
  if (!isDay(day) || rateUnit(provider, rate) !== "runner") return null;
  const usd = BASE_BOOK.usd(provider, rate, dayMs(day));
  return usd === null ? null : { microsPerMinute: Math.round(usd * 1_000_000) };
}

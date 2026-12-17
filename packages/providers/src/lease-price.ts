// What a Provider API lease costs: the price-file row RelayRunner picks for it before asking the
// provider, kept on the lease so it settles at the price in force when it was requested. The
// provider's price file is the record of truth for these providers; prices in code (BASE_PRICES)
// are only for providers on the external integration path, which have no price file.
import { decimalUnits, type BillingTerms } from "./lease-terms.ts";
import { type LeaseRow, shapeFits } from "./price-file.ts";

/** The price a lease was requested at: one machine row of the provider's price file. */
export interface LeasePrice extends BillingTerms {
  rate: string;
  /** USD for one `unit`, as the price file writes it. */
  priceUsd: string;
  unit: LeaseRow["unit"];
}

/** Seconds one unit stands for. */
const UNIT_SECONDS: Record<LeasePrice["unit"], bigint> = {
  machine_hour: 3600n,
  machine_second: 1n,
};

// A row's price an hour, in 10^-12 dollars, to compare rows priced in different units.
const perHour = (row: Pick<LeasePrice, "priceUsd" | "unit">) =>
  (decimalUnits(row.priceUsd) ?? 0n) * (3600n / UNIT_SECONDS[row.unit]);

/**
 * The row a lease asking for `want` is priced at: the cheapest whose machine meets every minimum,
 * the first by rate id when two tie. Null when no row fits.
 */
export function cheapestRow(
  rows: LeaseRow[],
  want: { os: string; arch: string; cpus?: number; memoryGib?: number },
): LeasePrice | null {
  const fitting = rows
    .filter((row) => shapeFits(row.shape, want))
    .sort((a, b) => {
      const diff = perHour(a) - perHour(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : a.rate.localeCompare(b.rate);
    });
  const row = fitting[0];
  if (!row) return null;
  return {
    rate: row.rate,
    priceUsd: row.priceUsd,
    unit: row.unit,
    minimumSeconds: row.minimumSeconds,
    incrementSeconds: row.incrementSeconds,
  };
}

/**
 * What RelayRunner pays the provider for `seconds` (an exact decimal string) of a lease, in
 * millionths of a US dollar: exact, rounded half-up once. 0 for a quantity that isn't a decimal.
 */
export function leaseCostMicros(seconds: string, price: Pick<LeasePrice, "priceUsd" | "unit">) {
  const quantity = decimalUnits(seconds);
  const usd = decimalUnits(price.priceUsd);
  if (quantity === null || usd === null) return 0;
  // seconds × 10^12 times dollars × 10^12, over the unit's seconds: dollars × 10^24.
  const numerator = quantity * usd;
  const denominator = UNIT_SECONDS[price.unit] * 10n ** 18n;
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

/**
 * What a user pays for something that costs RelayRunner `costMicros`. The same for now, so there's
 * no margin yet: this is the one place a margin goes when it arrives.
 */
export const sellMicros = (costMicros: number) => costMicros;

/** A lease's price a minute in micros, rounded, for the integer columns and estimates. */
export const microsPerMinute = (price: Pick<LeasePrice, "priceUsd" | "unit">) =>
  leaseCostMicros("60", price);

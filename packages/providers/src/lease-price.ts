// The price-file row a Provider API lease is priced at: RelayRunner picks it before asking the
// provider and keeps a copy linked to the lease, so the lease settles at the price in force when it
// was requested.
import { type BillingTerms, decimalUnits } from "./lease-terms.ts";
import { type LeaseRow, shapeFits } from "./price-file.ts";

/** The price a lease is charged at: the parts of its price row the money is worked out from. */
export interface LeasePrice extends BillingTerms {
  rate: string;
  /** USD for one `unit`, as the price file writes it. */
  priceUsd: string;
  unit: LeaseRow["unit"];
}

/** Seconds one unit stands for. */
const UNIT_SECONDS: Record<LeaseRow["unit"], bigint> = {
  machine_minute: 60n,
  machine_second: 1n,
};

// A row's price a minute, in 10^-12 dollars, to compare rows priced in different units.
const perMinute = (row: Pick<LeaseRow, "priceUsd" | "unit">) =>
  (decimalUnits(row.priceUsd) ?? 0n) * (60n / UNIT_SECONDS[row.unit]);

/**
 * The row a lease asking for `want` is priced at: the cheapest standard row (no `tier`) whose
 * machine meets every minimum, the first by rate id when two tie. Null when no row fits. A tiered
 * row, such as cheaper interruptible capacity, is a different product a lease doesn't ask for yet.
 */
export function cheapestRow(
  rows: LeaseRow[],
  want: { os: string; arch: string; cpus?: number; memoryGib?: number },
): LeaseRow | null {
  const fitting = rows
    .filter((row) => row.tier === null && shapeFits(row.shape, want))
    .sort((a, b) => {
      const diff = perMinute(a) - perMinute(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : a.rate.localeCompare(b.rate);
    });
  return fitting[0] ?? null;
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

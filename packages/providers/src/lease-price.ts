// The listed price a Provider API lease is priced at: RelayRunner picks it before asking the
// provider and keeps a copy linked to the lease, so the lease settles at the price in force when it
// was requested.
import { type BillingTerms, decimalUnits } from "./lease-terms.ts";
import { type MachinePrice, shapeFits } from "./price-file.ts";

/** The price a lease is charged at: the parts of its listed price the money is worked out from. */
export interface LeasePrice extends BillingTerms {
  /** The stored listed price (provider_listed_price.id). */
  listedPriceId: string;
  /** Its key, such as linux-x64-4cpu-16gib (priceKey). */
  key: string;
  /** USD for one `unit`, as the price file writes it. */
  priceUsd: string;
  unit: MachinePrice["unit"];
}

/** Seconds one unit stands for. */
const UNIT_SECONDS: Record<MachinePrice["unit"], bigint> = {
  machine_minute: 60n,
  machine_second: 1n,
};

// A price a minute, in 10^-12 dollars, to compare prices listed in different units.
const perMinute = (price: Pick<MachinePrice, "priceUsd" | "unit">) =>
  (decimalUnits(price.priceUsd) ?? 0n) * (60n / UNIT_SECONDS[price.unit]);

/**
 * The listed price a lease asking for `want` is priced at: the cheapest standard machine (no
 * `tier`) that meets every minimum, the first by key when two tie. Null when none fits. A tiered
 * price, such as cheaper interruptible capacity, is a different product a lease doesn't ask for yet.
 */
export function cheapestFit(
  prices: MachinePrice[],
  want: { os: string; arch: string; cpus?: number; memoryGib?: number },
): MachinePrice | null {
  const fitting = prices
    .filter((price) => price.tier === null && shapeFits(price.shape, want))
    .sort((a, b) => {
      const diff = perMinute(a) - perMinute(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : a.key.localeCompare(b.key);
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

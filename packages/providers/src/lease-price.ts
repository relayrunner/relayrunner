// The price-file row a Provider API lease is priced at: RelayRunner picks it before asking the
// provider and keeps a copy linked to the lease, so the lease settles at the price in force when it
// was requested.
import { decimalUnits } from "./lease-terms.ts";
import { type LeaseRow, shapeFits } from "./price-file.ts";

/** Seconds one unit stands for. */
const UNIT_SECONDS: Record<LeaseRow["unit"], bigint> = {
  machine_hour: 3600n,
  machine_second: 1n,
};

// A row's price an hour, in 10^-12 dollars, to compare rows priced in different units.
const perHour = (row: Pick<LeaseRow, "priceUsd" | "unit">) =>
  (decimalUnits(row.priceUsd) ?? 0n) * (3600n / UNIT_SECONDS[row.unit]);

/**
 * The row a lease asking for `want` is priced at: the cheapest whose machine meets every minimum,
 * the first by rate id when two tie. Null when no row fits.
 */
export function cheapestRow(
  rows: LeaseRow[],
  want: { os: string; arch: string; cpus?: number; memoryGib?: number },
): LeaseRow | null {
  const fitting = rows
    .filter((row) => shapeFits(row.shape, want))
    .sort((a, b) => {
      const diff = perHour(a) - perHour(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : a.rate.localeCompare(b.rate);
    });
  return fitting[0] ?? null;
}

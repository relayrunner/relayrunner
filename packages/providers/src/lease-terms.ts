// Provider API v1 money rules that aren't a price: the decimal strings usage and prices travel as,
// exact amounts from them, and the billable bound B on a lease's usage. The contract lives in
// providers/api and the partner guide (apps/site docs/providers/provider-api.mdx).

/** A quantity or price as the contract writes it: no sign, no exponent, at most 12 decimals. */
export const DECIMAL = /^\d+(\.\d{1,12})?$/;

const SCALE = 12;
const ONE = 10n ** BigInt(SCALE);

/** A decimal string as an integer of 10^-12 units, or null when it isn't one. */
export function decimalUnits(text: unknown): bigint | null {
  if (typeof text !== "string" || !DECIMAL.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole!) * ONE + BigInt(fraction.padEnd(SCALE, "0"));
}

/** 10^-12 units back to the shortest decimal string. */
export function unitsDecimal(units: bigint): string {
  const whole = units / ONE;
  const fraction = (units % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/** Whole seconds as a decimal string. */
export const secondsDecimal = (seconds: number) =>
  unitsDecimal(BigInt(Math.max(0, Math.trunc(seconds))) * ONE);

/** The smallest whole number of seconds at least `quantity`. */
export function ceilSeconds(quantity: string): number {
  const units = decimalUnits(quantity) ?? 0n;
  return Number((units + ONE - 1n) / ONE);
}

/**
 * Micro-dollars for `quantity` seconds at a price a minute, exact and rounded half-up once (the
 * contract's rule: round each line, then sum the rounded lines).
 */
export function amountMicros(quantity: string, microsPerMinute: number): number {
  const units = decimalUnits(quantity);
  if (units === null || !Number.isSafeInteger(microsPerMinute) || microsPerMinute < 0) return 0;
  const numerator = units * BigInt(microsPerMinute);
  const denominator = 60n * ONE;
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

// [CONFIRM] Price file caps for routed prices: a provider's minimum and increment can't be longer.
export const ROUTED_MINIMUM_SECONDS = 300;
export const ROUTED_INCREMENT_SECONDS = 60;
// Seconds RelayRunner adds to a lease's own time before the bound, for boot and teardown.
export const BOUND_GRACE_SECONDS = 120;

/** How a provider bills one listed price: the shortest charge and the step it rounds up to. */
export interface BillingTerms {
  minimumSeconds: number;
  incrementSeconds: number;
}

const roundUp = (seconds: number, step: number) =>
  step > 0 ? Math.ceil(seconds / step) * step : Math.ceil(seconds);

/** The seconds a provider bills for `seconds` of use: at least the minimum, rounded up to the increment. */
export const billableSeconds = (seconds: number, terms: BillingTerms) =>
  roundUp(Math.max(terms.minimumSeconds, seconds), terms.incrementSeconds);

/**
 * Bound B: the most seconds per allocated unit a lease can owe.
 * B = min(roundup(max(minimum, T + grace), increment), roundup(max_runtime, increment)),
 * T = endRef − acceptedAt, endRef = the job's completed_at, or (no job) RelayRunner's first DELETE.
 * An unknown endRef bounds the lease at its max runtime.
 */
export function boundSeconds(input: {
  terms: BillingTerms;
  maxRuntimeSeconds: number;
  acceptedAt: number;
  endRef: number | null;
}): number {
  const { terms } = input;
  const ceiling = roundUp(input.maxRuntimeSeconds, terms.incrementSeconds);
  if (input.endRef === null) return ceiling;
  const t = Math.max(0, (input.endRef - input.acceptedAt) / 1000);
  const own = roundUp(
    Math.max(terms.minimumSeconds, t + BOUND_GRACE_SECONDS),
    terms.incrementSeconds,
  );
  return Math.min(own, ceiling);
}

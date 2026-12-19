// The shapes a provider's code files (labels.ts, price-page.ts) answer in. They're plain
// structures, so a provider's folder needs nothing from the rest of RelayRunner.

/** How big a runner is: its vCPUs, and its memory when the label or the provider says. */
export interface RunnerSize {
  vcpus: number;
  memoryGb?: number;
}

/** The rate a label is priced at (a key of prices.json's `rates`) and its vCPUs. */
export interface LabelRate {
  rate: string;
  vcpus: number;
}

/** What a provider's labels.ts tells RelayRunner about a label, lowercase, as jobs carry it. */
export interface Labels {
  /** The rate and vCPUs a label asks for, or null when the label doesn't say. */
  rate(label: string): LabelRate | null;
  /** Its size, when it says more than `rate` does (memory). Defaults to `rate`'s vCPUs. */
  size?(label: string): RunnerSize | null;
}

/** A price read off a provider's page: USD a minute per vCPU or per runner, as `rates` says. */
export interface FoundPrice {
  rate: string;
  usd: number;
  /** The day it takes effect, when the page says (YYYY-MM-DD). */
  from?: string;
}

/**
 * Where a provider lists its prices for the daily price check, when it doesn't publish a price
 * file, and how to read them. `parse` throws when the page no longer looks as expected, so a
 * redesign shows up as a failed check instead of a wrong price.
 */
export interface PricePage {
  /** What the check fetches. */
  url: string;
  /** Where a person reads the same prices, for links. */
  page: string;
  parse(body: string): FoundPrice[];
}

export function found(rate: string, usd: number, from?: string): FoundPrice {
  if (!(usd > 0 && usd < 1)) throw new Error(`${rate}: unlikely price ${usd}`);
  return from ? { rate, usd, from } : { rate, usd };
}

/** The first dollar amount in some text: 0.004 in "$0.004 / min". */
export function dollars(text: string): number {
  const match = /\$\s*(\d+(?:\.\d+)?)/.exec(text);
  if (!match) throw new Error(`no price in "${text.slice(0, 80)}"`);
  return Number(match[1]);
}

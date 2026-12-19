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
  /**
   * The system it runs, when the label's words don't say (platformOf reads `macos`, `windows`
   * and `arm`). Null when the label can't tell, such as a profile its owner named.
   */
  platform?(label: string): RunnerPlatform | null;
}

/** The systems runners come in. */
export type RunnerPlatform = "linux" | "arm" | "windows" | "windows-arm" | "macos";

/** The platform a lowercase runner label names: macos, windows, arm or (otherwise) linux. */
export const platformOf = (label: string) => {
  if (label.includes("macos")) return "macos";
  if (label.includes("windows")) return "windows";
  return label.includes("arm") ? "arm" : "linux";
};

/** The platform a label names, with Windows on Arm told apart. */
export function labelPlatform(label: string): RunnerPlatform {
  const platform = platformOf(label);
  return platform === "windows" && label.includes("arm") ? "windows-arm" : platform;
}

/** The size a label's `pattern` finds (its first group), or `fallback` when it finds none. */
export const vcpusIn = (label: string, pattern: RegExp, fallback: number) => {
  const match = pattern.exec(label);
  return match ? Number(match[1]) : fallback;
};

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

/** The cells of the first Markdown table row with a cell that `matches`, trimmed. */
export function tableRow(body: string, matches: (cell: string) => boolean): string[] {
  for (const line of body.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.some(matches)) return cells;
  }
  throw new Error("row not found");
}

/** The first price in a table row's cells. */
export const priceCell = (cells: string[]) =>
  dollars(cells.find((cell) => cell.includes("$")) ?? "");

/** Whether a cell names `label` in its first `code` span. */
export const runnerIs = (label: string) => (cell: string) => /`([^`]+)`/.exec(cell)?.[1] === label;

/**
 * Labels for a provider whose runners are named by size (latchkey-small) rather than vCPU count.
 * `name` turns a label into the size's name, a key of `sizes` and of prices.json's `rates`.
 */
export function namedSizes(
  sizes: Record<string, { vcpus: number; memoryGb: number }>,
  name: (label: string) => string = (label) => label.split("-").slice(0, 2).join("-"),
): Labels {
  const size = (label: string) => {
    const key = name(label);
    return Object.hasOwn(sizes, key) ? { key, size: sizes[key]! } : null;
  };
  return {
    rate(label) {
      const found = size(label);
      return found ? { rate: found.key, vcpus: found.size.vcpus } : null;
    },
    size: (label) => size(label)?.size ?? null,
  };
}

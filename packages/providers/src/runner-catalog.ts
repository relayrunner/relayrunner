// Every runner a priced provider sells, for the Machine prices grid and chart on its provider page:
// one row per system (Linux x64, Linux Arm, Windows, macOS, GPU, or a variant such as
// memory-heavy), each runner with its label, size and list price. Prices come from the price book,
// so rows operators record in D1 show here too; sizes come from runnerSize where the label says.
import {
  CATALOG as PROVIDER_CATALOG,
  CATALOG_IDS,
  type CatalogId,
} from "@relayrunner/provider-catalog";
import type { ProviderId } from "./index.ts";
import {
  GITHUB_LABELS,
  GITHUB_LARGER,
  type GitHubRunner,
  listRate,
  type PriceBook,
  type RunnerPlatform,
  type RunnerSize,
  runnerSize,
} from "./prices.ts";

export type CatalogPlatform = RunnerPlatform | "gpu";

// Each system's name, in the order rows show.
const PLATFORM_NAMES: Record<CatalogPlatform, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  "windows-arm": "Windows Arm",
  macos: "macOS",
  gpu: "GPU",
};

interface Entry {
  /** The runs-on label, or for GitHub the rate (larger runners have no fixed label). */
  label: string;
  /** The label people know it by, when it isn't `label` (GitHub's `ubuntu-latest`). */
  name?: string;
  /** A size runnerSize can't read off the label. */
  size?: RunnerSize;
  /** GitHub's larger runners, which only Team and Enterprise plans can add. */
  larger?: true;
  /** A word on what sets it apart, such as "Intel" or "Windows". */
  note?: string;
}

interface Row {
  platform: CatalogPlatform;
  /** Set when a provider sells two lines on one system, such as BerryBox's memory-heavy. */
  variant?: string;
  runners: Entry[];
}

// GitHub's standard runners, by the rate jobs are priced at. macOS's size differs by image; this
// is the Apple silicon one macos-latest runs on.
const GITHUB_STANDARD: [CatalogPlatform, GitHubRunner, RunnerSize?][] = [
  ["linux", "linux-1-core"],
  ["linux", "linux-2-core"],
  ["arm", "linux-arm-2-core"],
  ["windows", "windows-2-core"],
  ["windows-arm", "windows-arm-2-core"],
  ["macos", "macos", { vcpus: 3, memoryGb: 7 }],
];

// The larger runners with a fixed label, and what sets apart those that share a row and size.
const GITHUB_LARGER_LABELS: Partial<Record<string, string>> = {
  "macos-xl": "macos-latest-xlarge",
  "macos-l": "macos-latest-large",
};
const GITHUB_NOTES: Partial<Record<string, string>> = {
  "macos-xl": "M2 Pro",
  "macos-l": "Intel",
  "linux-2-core-advanced": "Advanced",
  "linux-arm-2-core-larger": "Larger runner",
  "windows-arm-2-core-larger": "Larger runner",
  "linux-4-core-gpu": "Linux",
  "windows-4-core-gpu": "Windows",
};

/** GitHub's runners by system: the standard one or two, then the larger ones. */
const githubRows = (): Row[] =>
  (Object.keys(PLATFORM_NAMES) as CatalogPlatform[]).map((platform) => ({
    platform,
    runners: [
      ...GITHUB_STANDARD.filter((runner) => runner[0] === platform).map(([, rate, size]) => ({
        label: rate,
        name: rate === "macos" ? "macos-latest" : GITHUB_LABELS[rate],
        size,
      })),
      ...GITHUB_LARGER.filter((runner) => runner.platform === platform).map((runner) => ({
        label: runner.rate,
        name: GITHUB_LARGER_LABELS[runner.rate],
        size: runner.size,
        larger: true as const,
        note: GITHUB_NOTES[runner.rate],
      })),
    ],
  }));

// GitHub's. The runner clouds list theirs in runners.json's grid.
const CODE_CATALOG: Partial<Record<Exclude<ProviderId, CatalogId>, Row[]>> = {
  // https://docs.github.com/en/billing/reference/actions-runner-pricing
  github: githubRows(),
};

export interface CatalogRunner {
  /** The runs-on label, or for GitHub the rate, the key a provider report's runner goes by. */
  label: string;
  /** What to call it: its label, or the name GitHub's docs give it. Null for a larger runner. */
  name: string | null;
  size: RunnerSize | null;
  /** USD a minute at list price, or null when the book has no price for it. */
  usd: number | null;
  larger: boolean;
  note: string | null;
}

export interface CatalogRow {
  platform: CatalogPlatform;
  /** A provider's second line on one system, such as "Memory-heavy", or null for its main one. */
  variant: string | null;
  /** "Linux x64", or "Linux x64 · Memory-heavy" for a provider's second line on one system. */
  name: string;
  runners: CatalogRunner[];
}

const CATALOG: Partial<Record<ProviderId, Row[]>> = {
  ...CODE_CATALOG,
  ...Object.fromEntries(
    CATALOG_IDS.flatMap((id) => {
      const { grid } = PROVIDER_CATALOG[id].runners;
      return grid ? [[id, grid]] : [];
    }),
  ),
};

/** Every provider with runners listed. */
export const CATALOG_PROVIDERS = Object.keys(CATALOG) as ProviderId[];

/** A provider's runners by system, priced at `at` (now by default). Empty when it has none listed. */
export function runnerCatalog(book: PriceBook, provider: string, at = Date.now()): CatalogRow[] {
  const rows = CATALOG[provider as ProviderId] ?? [];
  return rows.map(({ platform, variant, runners }) => ({
    platform,
    variant: variant ?? null,
    name: variant ? `${PLATFORM_NAMES[platform]} · ${variant}` : PLATFORM_NAMES[platform],
    runners: runners.map((entry) => ({
      label: entry.label,
      name: provider === "github" ? (entry.name ?? null) : entry.label,
      size: entry.size ?? runnerSize(provider, entry.label),
      usd:
        provider === "github"
          ? book.usd("github", entry.label, at)
          : listRate(book, provider as ProviderId, entry.label, at),
      larger: entry.larger ?? false,
      note: entry.note ?? null,
    })),
  }));
}

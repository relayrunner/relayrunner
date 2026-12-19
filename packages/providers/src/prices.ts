// List prices for hosted runners, in USD, read from each service's public price page. They are
// estimates: RelayRunner never sees the bill, so plan allowances, credits and discounts are left
// out.
//
// Code says how prices are shaped: which rates a provider has and how a runner label turns into
// one (a size times a per-vCPU rate, say). The numbers are dated book prices, keyed by rate. The
// ones below are the base list; the API adds prices operators record in D1 on top, so a price
// change needs no deploy. A change is a new price from the day it took effect, and old ones stay, so
// a job is always priced at what a minute cost on the day it ran. Provider API leases aren't
// priced from this book but from the prices a provider lists in its version 2 price file
// (provider_listed_price).
import {
  CATALOG,
  CATALOG_IDS,
  type CatalogId,
  isCatalogId,
  labelPlatform,
  type NamespaceShape,
  namespaceUnits,
  platformOf,
} from "@relayrunner/provider-catalog";
import type { ProviderId } from "./index.ts";

export { isNamespaceProfile, type NamespaceShape, platformOf } from "@relayrunner/provider-catalog";

/** When the base prices below were last checked against the services' pages. */
export const PRICES_CHECKED = "2026-11-11";

/** The systems runners come in, for comparing runners across providers. */
export type RunnerPlatform = "linux" | "arm" | "windows" | "windows-arm" | "macos";

/** A GitHub larger runner: what it's called, its billing SKU, size and list price. */
export interface GitHubLargerRunner {
  rate: string;
  sku: string;
  name: string;
  platform: RunnerPlatform | "gpu";
  size: RunnerSize;
  usd: number;
}

// Linux and Windows larger runners: 4 GB a core.
const coreLadder = (os: "linux" | "windows", arm: boolean, prices: [number, number][]) =>
  prices.map(([cores, usd]): GitHubLargerRunner => ({
    rate: `${os}${arm ? "-arm" : ""}-${cores}-core`,
    sku: `${os}_${cores}_core${arm ? "_arm" : ""}`,
    name: `${os === "linux" ? "Linux" : "Windows"}${arm ? " Arm" : ""} ${cores}-core`,
    platform: os === "linux" ? (arm ? "arm" : "linux") : arm ? "windows-arm" : "windows",
    size: { vcpus: cores, memoryGb: cores * 4 },
    usd,
  }));

/**
 * GitHub's larger runners, for Team and Enterprise plans. Each is named by the org that makes it, so
 * jobs can't be matched to one by label; they price the catalog on the GitHub provider page.
 * https://docs.github.com/en/billing/reference/actions-runner-pricing (checked 2026-11-20)
 */
export const GITHUB_LARGER: GitHubLargerRunner[] = [
  // 2-core larger runners. Their rates are named apart from the standard 2-core runners', which
  // share these SKUs' names but not always their prices (Windows Arm is $0.010 standard).
  {
    rate: "linux-2-core-advanced",
    sku: "linux_2_core_advanced",
    name: "Linux Advanced 2-core",
    platform: "linux",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.006,
  },
  {
    rate: "linux-arm-2-core-larger",
    sku: "linux_2_core_arm",
    name: "Linux Arm 2-core",
    platform: "arm",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.005,
  },
  {
    rate: "windows-arm-2-core-larger",
    sku: "windows_2_core_arm",
    name: "Windows Arm 2-core",
    platform: "windows-arm",
    size: { vcpus: 2, memoryGb: 8 },
    usd: 0.008,
  },
  ...coreLadder("linux", false, [
    [4, 0.012],
    [8, 0.022],
    [16, 0.042],
    [32, 0.082],
    [64, 0.162],
    [96, 0.252],
  ]),
  ...coreLadder("linux", true, [
    [4, 0.008],
    [8, 0.014],
    [16, 0.026],
    [32, 0.05],
    [64, 0.098],
  ]),
  ...coreLadder("windows", false, [
    [4, 0.022],
    [8, 0.042],
    [16, 0.082],
    [32, 0.162],
    [64, 0.322],
    [96, 0.552],
  ]),
  ...coreLadder("windows", true, [
    [4, 0.014],
    [8, 0.026],
    [16, 0.05],
    [32, 0.098],
    [64, 0.194],
  ]),
  {
    rate: "macos-xl",
    sku: "macos_xl",
    name: "macOS M2 Pro",
    platform: "macos",
    size: { vcpus: 5, memoryGb: 14 },
    usd: 0.102,
  },
  {
    rate: "macos-l",
    sku: "macos_l",
    name: "macOS 12-core",
    platform: "macos",
    size: { vcpus: 12, memoryGb: 30 },
    usd: 0.077,
  },
  {
    rate: "linux-4-core-gpu",
    sku: "linux_4_core_gpu",
    name: "Linux GPU 4-core",
    platform: "gpu",
    size: { vcpus: 4, memoryGb: 28 },
    usd: 0.052,
  },
  {
    rate: "windows-4-core-gpu",
    sku: "windows_4_core_gpu",
    name: "Windows GPU 4-core",
    platform: "gpu",
    size: { vcpus: 4, memoryGb: 28 },
    usd: 0.102,
  },
];

// GitHub's. The runner clouds' come from the `rates` in their prices.json.
const CODE_RATES = {
  github: {
    "linux-1-core": "runner",
    "linux-2-core": "runner",
    "linux-arm-2-core": "runner",
    "windows-2-core": "runner",
    "windows-arm-2-core": "runner",
    macos: "runner",
    ...Object.fromEntries(GITHUB_LARGER.map(({ rate }) => [rate, "runner" as const])),
  },
} as const satisfies Partial<Record<ProviderId, Record<string, "vcpu" | "runner">>>;

export type PricedProvider = keyof typeof CODE_RATES | CatalogId;

/** A provider's rates, and what one minute of each is per. */
export const RATES: Record<PricedProvider, Readonly<Record<string, "vcpu" | "runner">>> = {
  ...CODE_RATES,
  ...(Object.fromEntries(
    CATALOG_IDS.flatMap((id) => {
      const prices = CATALOG[id].prices;
      return prices ? [[id, prices.rates]] : [];
    }),
  ) as Record<CatalogId, Record<string, "vcpu" | "runner">>),
};

/** GitHub's standard hosted runners, the ones jobs name by a fixed label. */
export type GitHubRunner =
  | "linux-1-core"
  | "linux-2-core"
  | "linux-arm-2-core"
  | "windows-2-core"
  | "windows-arm-2-core"
  | "macos";

/**
 * The `runs-on` label GitHub's docs give each standard runner, the name people know it by. Where
 * one runner has several labels (`ubuntu-latest`, `ubuntu-24.04`), this is the first one listed.
 * macOS has none: one rate covers several images (`macos-latest`, `macos-15-intel`), so it stays
 * "macOS". https://docs.github.com/en/actions/reference/runners/github-hosted-runners
 */
export const GITHUB_LABELS: Record<Exclude<GitHubRunner, "macos">, string> = {
  "linux-1-core": "ubuntu-slim",
  "linux-2-core": "ubuntu-latest",
  "linux-arm-2-core": "ubuntu-24.04-arm",
  "windows-2-core": "windows-latest",
  "windows-arm-2-core": "windows-11-arm",
};

/** The one rate a provider operators added has: a minute of any of its runners. */
export const ADDED_RATE = "runner";

/**
 * Whether a provider has this rate: one RATES lists, or the per-runner rate of a provider RATES
 * doesn't price (the admin only records that one for providers operators added).
 */
export const isRate = (provider: string, rate: string) => rateUnit(provider, rate) !== null;

/** What a minute of a rate is per: one vCPU or the whole runner. Null for a rate it doesn't have. */
export function rateUnit(provider: string, rate: string): "vcpu" | "runner" | null {
  if (!Object.hasOwn(RATES, provider)) return rate === ADDED_RATE ? "runner" : null;
  const rates: Record<string, "vcpu" | "runner"> = RATES[provider as PricedProvider];
  return Object.hasOwn(rates, rate) ? rates[rate]! : null;
}

/**
 * USD for a minute of one rate (per vCPU or per runner, as RATES says), from `from` (a UTC day,
 * YYYY-MM-DD) until the same rate's next row. A rate's first row also covers anything earlier,
 * since it's the oldest price we know.
 */
export interface BookPrice {
  /** A provider in RATES, or one operators added (base rows are all in RATES). */
  provider: string;
  rate: string;
  usd: number;
  from: string;
  /** Set on rows operators recorded (the API's provider_price); base rows have none. */
  id?: string;
  source?: string | null;
  createdBy?: string;
}

const vcpu = (perRunner: number, vcpus: number) => perRunner / vcpus;

// GitHub's. The runner clouds' come from their prices.json.
const CODE_PRICES: BookPrice[] = [
  // GitHub, in a private repo; standard runners are free in public ones.
  // https://docs.github.com/en/billing/reference/actions-runner-pricing
  { provider: "github", rate: "linux-1-core", usd: 0.002, from: "2026-11-11" },
  { provider: "github", rate: "linux-2-core", usd: 0.006, from: "2026-11-11" },
  { provider: "github", rate: "linux-arm-2-core", usd: 0.005, from: "2026-11-11" },
  { provider: "github", rate: "windows-2-core", usd: 0.01, from: "2026-11-11" },
  { provider: "github", rate: "windows-arm-2-core", usd: 0.01, from: "2026-11-11" },
  { provider: "github", rate: "macos", usd: 0.062, from: "2026-11-11" },
  ...GITHUB_LARGER.map(({ rate, usd }) => ({ provider: "github", rate, usd, from: "2026-11-20" })),
];

// A runner cloud's price, as a book row: a minute's, per vCPU when it's quoted for a runner of
// `forVcpus`.
const catalogPrices = (id: CatalogId): BookPrice[] =>
  (CATALOG[id].prices?.prices ?? []).map(({ rate, usd, usdPerHour, forVcpus, from }) => {
    const minute = usd ?? usdPerHour! / 60;
    return { provider: id, rate, usd: forVcpus ? vcpu(minute, forVcpus) : minute, from };
  });

export const BASE_PRICES: BookPrice[] = [...CODE_PRICES, ...CATALOG_IDS.flatMap(catalogPrices)];

/** A UTC day (YYYY-MM-DD) as epoch ms at its midnight. */
export const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Whether a string is a UTC day, YYYY-MM-DD. */
export const isDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(dayMs(day));

/** The UTC day a moment falls on, YYYY-MM-DD. */
export const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** Price rows, ready to look up. Build one with priceBook. */
export interface PriceBook {
  /** USD for a minute of a rate at `at` (epoch ms), or null when it has no rows. */
  usd(provider: string, rate: string, at: number): number | null;
  /** A rate's rows in effect, oldest first. */
  history(provider: string, rate: string): BookPrice[];
  /**
   * Every moment a price changed, oldest first, as epoch ms. Between two of these every price is
   * fixed, so a report can sum minutes per stretch and price each stretch once.
   */
  changes: number[];
  /**
   * The shape behind a label that doesn't say it, as a workspace's connected provider reported
   * it (a Namespace runner profile). Only a workspace's book has it: see withRunnerShapes.
   */
  shapeOf?(provider: string, label: string): NamespaceShape | undefined;
  /**
   * Dollars a minute of a label at a provider that publishes a price file, from the prices it
   * listed at `at`: null when the file lists neither the label nor its machine, undefined when the
   * provider has no stored file. See withListedPrices.
   */
  listedRate?(provider: string, label: string, at: number): number | null | undefined;
}

/**
 * A book that also prices the labels whose shapes a workspace's connections reported, keyed by
 * lowercase label. Namespace profiles are the only such labels today.
 */
export function withRunnerShapes(
  book: PriceBook,
  shapes: ReadonlyMap<string, NamespaceShape>,
): PriceBook {
  if (!shapes.size) return book;
  return {
    ...book,
    shapeOf: (provider, label) =>
      provider === "namespace" ? shapes.get(label.toLowerCase()) : undefined,
  };
}

/**
 * Looks up book prices, leaving out any for a rate RATES doesn't list. Prices for the same rate and
 * day replace earlier ones in the list, so prices added on top of BASE_PRICES win.
 */
export function priceBook(rows: BookPrice[]): PriceBook {
  const byRate = new Map<string, Map<string, BookPrice>>();
  for (const row of rows) {
    if (!isRate(row.provider, row.rate)) continue;
    const key = `${row.provider}:${row.rate}`;
    const days = byRate.get(key) ?? new Map<string, BookPrice>();
    days.set(row.from, row);
    byRate.set(key, days);
  }
  const histories = new Map(
    [...byRate].map(([key, days]) => [
      key,
      [...days.values()].sort((a, b) => a.from.localeCompare(b.from)),
    ]),
  );
  const changes = new Set<number>();
  for (const history of histories.values())
    for (const row of history.slice(1)) changes.add(dayMs(row.from));
  const history = (provider: string, rate: string) => histories.get(`${provider}:${rate}`) ?? [];
  return {
    usd(provider, rate, at) {
      let usd: number | null = null;
      for (const [i, row] of history(provider, rate).entries())
        if (i === 0 || dayMs(row.from) <= at) usd = row.usd;
      return usd;
    },
    history,
    changes: [...changes].sort((a, b) => a - b),
  };
}

const RATE_NAMES: Record<string, string> = {
  linux: "Linux x64",
  arm: "Linux Arm",
  windows: "Windows",
  macos: "macOS",
  standard: "Standard",
  premium: "Premium",
  memory: "Memory-heavy",
  ...GITHUB_LABELS,
  // GitHub's larger runners have no fixed label, so they go by size: "Linux Arm 8-core".
  ...Object.fromEntries(GITHUB_LARGER.map(({ rate, name }) => [rate, name])),
};

/** A rate as people say it, such as "Linux Arm" or `ubuntu-slim`. */
export const rateName = (rate: string) => RATE_NAMES[rate] ?? rate;

/** One of a provider's rates with every price it has had, oldest first. */
export interface RatePrices {
  rate: string;
  per: "vcpu" | "runner";
  history: { usd: number; from: string }[];
}

/** A provider's rates and their price history, or none for a provider without list prices. */
export function ratePrices(book: PriceBook, provider: string): RatePrices[] {
  if (!Object.hasOwn(RATES, provider)) return [];
  return Object.entries(RATES[provider as PricedProvider]).map(([rate, per]) => ({
    rate,
    per,
    history: book.history(provider, rate).map(({ usd, from }) => ({ usd, from })),
  }));
}

/** The row of a price history (oldest first) in effect at `at`: the oldest row also covers earlier. */
export const priceAt = <T extends { from: string }>(history: T[], at = Date.now()) =>
  history.findLast((row, i) => i === 0 || dayMs(row.from) <= at);

/** The base list on its own, for places without the API's rows, such as the docs site. */
export const BASE_BOOK = priceBook(BASE_PRICES);

/** "$0.008/min", or "—" without a known price. */
export const rateText = (perMinute: number | null) =>
  perMinute === null ? "—" : `$${Number(perMinute.toFixed(5))}/min`;

/** What a minute on one of GitHub's standard runners cost in a private repo at `at`. */
export const githubRate = (book: PriceBook, runner: GitHubRunner, at = Date.now()) =>
  book.usd("github", runner, at);

// GitHub's hosted runners a job on another runner compares with, smallest first. GPU runners have
// no system to match. Standard macOS differs by image, so it counts as the 3 vCPUs of the Apple
// silicon one macos-latest picks. Built on first use: the sizes it reads are defined further down.
let githubMatches: { rate: string; platform: RunnerPlatform; vcpus: number }[] | undefined;
const matchesOf = () =>
  (githubMatches ??= Object.keys(RATES.github)
    .flatMap((rate) => {
      const platform = rate.includes("gpu") ? null : runnerPlatform("github", rate);
      const vcpus = rate === "macos" ? 3 : runnerSize("github", rate)?.vcpus;
      return platform && vcpus ? [{ rate, platform, vcpus }] : [];
    })
    .toSorted((a, b) => a.vcpus - b.vcpus));

/**
 * The GitHub-hosted runner rate a job on another runner compares with: the same system, and the
 * fewest vCPUs that still has as many as the job's runner, standard runners before larger ones.
 * Null when GitHub has no runner of that system that big.
 */
export function githubMatch(platform: RunnerPlatform, vcpus: number): string | null {
  return matchesOf().find((r) => r.platform === platform && r.vcpus >= vcpus)?.rate ?? null;
}

/**
 * The larger runner rate (GITHUB_LARGER) a GitHub-hosted job's label names, or null when it names
 * none RelayRunner can price. The larger macOS sizes have fixed labels (`macos-latest-xlarge`);
 * Linux and Windows ones are named by their org, so only a label with its size in it counts,
 * such as `ubuntu-24.04-16core` or `windows-8-cores`.
 */
export function githubLargerRate(label: string): string | null {
  const lower = label.toLowerCase();
  if (/^macos-.+-xlarge$/.test(lower)) return "macos-xl";
  if (/^macos-.+-large$/.test(lower)) return "macos-l";
  const cores = count(NAMED_SIZE.exec(lower));
  const platform = platformOf(lower);
  if (!cores || platform === "macos") return null;
  const os = platform === "windows" ? "windows" : "linux";
  const arm = lower.includes("arm") ? "-arm" : "";
  const gpu = lower.includes("gpu") ? "-gpu" : "";
  const rate = `${os}${arm}-${cores}-core${gpu}`;
  return GITHUB_LARGER.some((runner) => runner.rate === rate) ? rate : null;
}

/**
 * The platform a provider's runner label asks for, or null when the label doesn't say (a
 * Namespace profile or a GitHub larger runner is named by whoever made it). For GitHub, `label`
 * is the standard runner's rate, such as `linux-arm-2-core`.
 */
export function runnerPlatform(provider: string, label: string): RunnerPlatform | null {
  const lower = label.toLowerCase();
  if (provider === "github" && !Object.hasOwn(RATES.github, lower)) return null;
  const labels = isCatalogId(provider) ? CATALOG[provider].labels : undefined;
  return labels?.platform ? labels.platform(lower) : labelPlatform(lower);
}

// Whether a rate is priced per runner rather than per vCPU.
const isRunnerRate = (provider: string, rate: string) =>
  Object.hasOwn(RATES, provider) &&
  (RATES[provider as PricedProvider] as Record<string, string>)[rate] === "runner";

/** Whether RelayRunner knows a hosted provider's list prices, so it can count what jobs cost. */
export const hasListPrices = (provider: string) =>
  provider !== "github" && Object.hasOwn(RATES, provider);

/** What a minute on a Namespace shape costs at list price at `at`, or null without a price. */
function namespaceRate(book: PriceBook, shape: NamespaceShape, at: number) {
  const usd = book.usd("namespace", shape.platform, at);
  return usd === null ? null : usd * namespaceUnits(shape);
}

/**
 * The rate a label is priced at and its vCPU count, or null when RelayRunner can't tell. Tests
 * check labels against this rather than against prices, which change.
 */
export function labelRate(
  provider: ProviderId,
  label: string,
): { rate: string; vcpus: number } | null {
  return isCatalogId(provider) ? CATALOG[provider].labels.rate(label) : null;
}

/**
 * What a minute cost on a runner type at `at` (epoch ms, now by default), at list price, by the
 * label that names it (as the Job times environment carries it, lowercase), or null when
 * RelayRunner doesn't know: Groundbox's auto size and RunsOn don't say their size in the label,
 * a Namespace profile is priced only from a workspace's book (withRunnerShapes), and GitHub's
 * runners are priced by githubRate.
 */
export function listRate(
  book: PriceBook,
  provider: ProviderId,
  label: string,
  at = Date.now(),
): number | null {
  // A provider's price file is the record of its prices: code prices only one without a file.
  const listed = book.listedRate?.(provider, label, at);
  if (listed !== undefined) return listed;
  const sized = labelRate(provider, label);
  if (!sized) {
    const shape = book.shapeOf?.(provider, label);
    return shape ? namespaceRate(book, shape, at) : null;
  }
  const usd = book.usd(provider, sized.rate, at);
  if (usd === null) return null;
  return isRunnerRate(provider, sized.rate) ? usd : usd * sized.vcpus;
}

/** How big a runner is: its vCPUs, and its memory when the label or the service says. */
export interface RunnerSize {
  vcpus: number;
  memoryGb?: number;
}

// GitHub's runners in a private repo, by the rate that names them. Standard macOS isn't here: its
// size differs by image (Intel or Apple silicon).
const GITHUB_SIZES: Partial<Record<string, RunnerSize>> = {
  "linux-1-core": { vcpus: 1, memoryGb: 5 },
  "linux-2-core": { vcpus: 2, memoryGb: 8 },
  "linux-arm-2-core": { vcpus: 2, memoryGb: 8 },
  "windows-2-core": { vcpus: 2, memoryGb: 8 },
  "windows-arm-2-core": { vcpus: 2, memoryGb: 8 },
  ...Object.fromEntries(GITHUB_LARGER.map(({ rate, size }) => [rate, size])),
};

// Cloudflare Containers instance types RelayRunner runs jobs on.
const CLOUDFLARE_SIZES: Partial<Record<string, RunnerSize>> = {
  "standard-1": { vcpus: 0.5, memoryGb: 4 },
  "standard-2": { vcpus: 1, memoryGb: 6 },
  "standard-3": { vcpus: 2, memoryGb: 8 },
  "standard-4": { vcpus: 4, memoryGb: 12 },
};

// A size written into a label its owner named, such as `ubuntu-24.04-16core` or `linux-8-cores`.
const NAMED_SIZE = /(?:^|[-_.])(\d{1,3})-?(?:v?cpus?|cores?)(?=$|[-_.])/;

const count = (match: RegExpExecArray | null) => (match ? Number(match[1]) || null : null);

/**
 * A runner's size by its provider and the label that names it (lowercase, as the Job times
 * environment carries it), or null when RelayRunner can't tell, such as a Namespace profile.
 */
export function runnerSize(provider: string, label: string): RunnerSize | null {
  if (isCatalogId(provider)) {
    const { labels } = CATALOG[provider];
    if (labels.size) return labels.size(label);
    const sized = labels.rate(label);
    return sized ? { vcpus: sized.vcpus } : named(label);
  }
  switch (provider) {
    case "github":
      return GITHUB_SIZES[label] ?? named(label);
    case "cloudflare":
      return CLOUDFLARE_SIZES[label] ?? null;
    // A size in the label: other runners, providers added in the admin.
    default:
      return named(label);
  }
}

function named(label: string): RunnerSize | null {
  const vcpus = count(NAMED_SIZE.exec(label));
  return vcpus ? { vcpus } : null;
}

/** "4 vCPU · 16 GB", or null for an unknown size. */
export function sizeText(size: RunnerSize | null | undefined): string | null {
  if (!size) return null;
  const vcpus = `${size.vcpus} vCPU`;
  return size.memoryGb ? `${vcpus} · ${size.memoryGb} GB` : vcpus;
}

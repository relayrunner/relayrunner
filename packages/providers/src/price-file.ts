// A price file: the prices a provider publishes on its own site for RelayRunner to read, so a
// price change needs no pull request. An operator sets the file's URL in Admin › Providers and the
// daily price check reads it (apps/api/src/providers/prices/price-check.ts). The format is strict: one
// field out of place and the whole file is ignored, so a broken file never applies half its prices.
// The docs page "Publish your prices" (apps/site) describes it for providers.
import type { ProviderId } from "./index.ts";
import { found, leaseOnly, ourCopy, priceFileOf } from "@relayrunner/provider-catalog";
import type { FoundPrice, PriceSource } from "./price-sources.ts";
import {
  type BookPrice,
  dayMs,
  dayOf,
  isDay,
  labelRate,
  type PriceBook,
  priceAt,
  type RatePrices,
  rateUnit,
  runnerPlatform,
  runnerSize,
} from "./prices.ts";
import { DECIMAL, ROUTED_INCREMENT_SECONDS, ROUTED_MINIMUM_SECONDS } from "./lease-terms.ts";

/** Where the docs suggest a provider puts its file. */
export const PRICE_FILE_PATH = "/.well-known/runner-prices.json";

// The JSON Schema for the file, in providers/api/runner-prices.json and published by the site at /schemas/runner-prices.json so a
// provider's editor or CI can check it. A file may name it in `$schema`. Keep the two in step.
const ROOT_KEYS = new Set(["$schema", "version", "prices"]);
// Version 2 adds `api`: the Provider API facts of a provider that takes jobs through it.
const ROOT_KEYS_V2 = new Set([...ROOT_KEYS, "api"]);
const PRICE_KEYS = new Set(["rate", "per", "usd_per_minute", "from"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, allowed: Set<string>, where: string) {
  const extra = Object.keys(value).find((key) => !allowed.has(key));
  if (extra) throw new Error(`${where}: unknown field "${extra}"`);
}

/**
 * The prices in a provider's price file. Throws on anything that doesn't match the format, or on a
 * price whose `per` disagrees with how RelayRunner prices that rate. Rates RelayRunner doesn't have
 * yet are left out, since nothing could be priced with them.
 */
export function parsePriceFile(provider: string, body: string): FoundPrice[] {
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    throw new Error("not JSON");
  }
  if (!isObject(file)) throw new Error("not a JSON object");
  if (file.version === 2) return parseVersion2(file);
  onlyKeys(file, ROOT_KEYS, "file");
  if (file.version !== 1)
    throw new Error(
      `version is ${JSON.stringify(file.version)}, but only versions 1 and 2 are supported`,
    );
  if (!Array.isArray(file.prices) || file.prices.length === 0)
    throw new Error("prices must be a list with at least one price");

  const seen = new Set<string>();
  return file.prices.flatMap((entry: unknown, i): FoundPrice[] => {
    const where = `prices[${i}]`;
    if (!isObject(entry)) throw new Error(`${where}: not an object`);
    onlyKeys(entry, PRICE_KEYS, where);
    const { rate, per, usd_per_minute: usd, from } = entry;
    if (typeof rate !== "string" || !rate) throw new Error(`${where}: rate must be a string`);
    if (per !== "vcpu" && per !== "runner")
      throw new Error(`${where}: per must be "vcpu" or "runner"`);
    // A string, so no price is rounded on its way through JSON.
    if (typeof usd !== "string" || !/^\d+(\.\d+)?$/.test(usd))
      throw new Error(`${where}: usd_per_minute must be a decimal string, like "0.004"`);
    if (from !== undefined && (typeof from !== "string" || !isDay(from)))
      throw new Error(`${where}: from must be a day, like "2026-12-01"`);
    const key = `${rate} ${from ?? ""}`;
    if (seen.has(key)) throw new Error(`${where}: ${rate} is listed twice for the same day`);
    seen.add(key);

    // A provider may name a rate by its runs-on label (groundbox-macos-6vcpu for macos-6vcpu).
    const known =
      rateUnit(provider, rate) === null ? labelRate(provider as ProviderId, rate)?.rate : rate;
    if (known === undefined) return [];
    const unit = rateUnit(provider, known);
    if (unit === null) return [];
    if (unit !== per) throw new Error(`${where}: ${rate} is priced per ${unit}, not per ${per}`);
    return [found(known, Number(usd), from)];
  });
}

// Version 2, the one format for every provider: one listed price per machine (or other item),
// priced per unit, with the machine's shape and the provider's minimum and increment. A price has
// no id of its own: its shape and `tier` say which machine it is (its key, see priceKey). `labels`
// lists the runs-on labels a price covers, for a provider that takes jobs by label; `tier` marks a
// price that isn't for the standard machine of its shape (cheaper interruptible capacity, a premium
// line), so a lease, which asks for a shape, never lands on it. A price RelayRunner can't use (an
// unknown field or value, an item it doesn't route yet, or terms past the routed caps) is dropped on
// its own, so a provider can add to its file before RelayRunner reads the new parts. The file is
// still rejected when it isn't a list of prices, lists one machine twice for the same day, or puts
// one label on two prices for the same day.
const PRICE_KEYS_V2 = new Set([
  "item",
  "basis",
  "unit",
  "price_usd",
  "shape",
  "minimum_seconds",
  "increment_seconds",
  "included",
  "scope",
  "from",
  "labels",
  "tier",
]);
const SHAPE_KEYS = new Set(["os", "arch", "images", "cpus", "memory_gib"]);
// Seconds a unit stands for, for the units a v1 route can be priced in, by the item it prices.
// Runner clouds list prices a minute, so a minute unit lets a file repeat the pricing page; a
// second unit fits a provider that bills and lists per second.
const UNIT_SECONDS: Record<string, Record<string, number>> = {
  machine: { machine_minute: 60, machine_second: 1 },
  cpu: { vcpu_minute: 60, vcpu_second: 1 },
};
/** A price's billing terms when it leaves them out: per second, with no minimum. */
export const DEFAULT_MINIMUM_SECONDS = 0;
export const DEFAULT_INCREMENT_SECONDS = 1;
const ITEM_PER: Record<string, "runner" | "vcpu"> = { machine: "runner", cpu: "vcpu" };

/**
 * A listed price's key: its item (left out for a machine), shape and tier, such as
 * `linux-x64-4cpu-16gib` or `linux-x64-4cpu-16gib-flex`. Two prices with one key are for the same
 * machine, so a dated price replaces an undated one with the same key.
 */
export function priceKey(
  item: string,
  shape: Record<string, unknown>,
  tier: string | null,
): string {
  const part = (value: unknown, unit: string) =>
    typeof value === "number" ? [`${value}${unit}`] : [];
  return [
    ...(item === "machine" ? [] : [item]),
    typeof shape.os === "string" ? shape.os : "any",
    typeof shape.arch === "string" ? shape.arch : "any",
    ...part(shape.cpus, "cpu"),
    ...part(shape.memory_gib, "gib"),
    ...(tier ? [tier] : []),
  ].join("-");
}

interface ReadPrice {
  /** The price in dollars a minute of its item, under its key (priceKey). */
  price: FoundPrice;
  per: "runner" | "vcpu";
  labels: string[];
  tier: string | null;
  minimumSeconds: number;
  incrementSeconds: number;
}

const isLabels = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((label) => typeof label === "string" && label.length > 0);

/** What a version 2 price is, or why RelayRunner drops it. */
function readPrice(entry: unknown): ReadPrice | { dropped: string } {
  if (!isObject(entry)) return { dropped: "not an object" };
  const extra = Object.keys(entry).find((key) => !PRICE_KEYS_V2.has(key));
  if (extra) return { dropped: `unknown field "${extra}"` };
  const { item, basis, unit, price_usd: usd, shape, from, scope, included } = entry;
  const { labels = [], tier = null } = entry;
  if (!isLabels(labels)) return { dropped: "labels must be a list of labels" };
  if (tier !== null && (typeof tier !== "string" || !tier))
    return { dropped: "tier must be a string" };
  const minimum = entry.minimum_seconds ?? DEFAULT_MINIMUM_SECONDS;
  const increment = entry.increment_seconds ?? DEFAULT_INCREMENT_SECONDS;
  if (typeof item !== "string" || !ITEM_PER[item])
    return { dropped: `item ${String(item)} isn't routed` };
  if (basis !== "fixed" && basis !== "allocated")
    return { dropped: `basis ${String(basis)} isn't routed` };
  const seconds = typeof unit === "string" ? UNIT_SECONDS[item]![unit] : undefined;
  if (!seconds) return { dropped: `unit ${String(unit)} doesn't price ${item}` };
  if (typeof usd !== "string" || !DECIMAL.test(usd))
    return { dropped: "price_usd must be a decimal string" };
  if (!isObject(shape) || Object.keys(shape).some((key) => !SHAPE_KEYS.has(key)))
    return { dropped: "shape must be an object of os, arch, images, cpus, memory_gib" };
  if (scope !== undefined && scope !== "lease")
    return { dropped: `scope ${String(scope)} isn't routed` };
  if (included !== undefined || Number(usd) === 0)
    return { dropped: "included usage isn't priced" };
  if (
    !Number.isSafeInteger(minimum) ||
    (minimum as number) < 0 ||
    (minimum as number) > ROUTED_MINIMUM_SECONDS
  )
    return { dropped: `minimum_seconds must be 0 to ${ROUTED_MINIMUM_SECONDS}` };
  if (
    !Number.isSafeInteger(increment) ||
    (increment as number) < 1 ||
    (increment as number) > ROUTED_INCREMENT_SECONDS
  )
    return { dropped: `increment_seconds must be 1 to ${ROUTED_INCREMENT_SECONDS}` };
  if (from !== undefined && (typeof from !== "string" || !isDay(from)))
    return { dropped: "from must be a day" };
  // Dollars a minute, as the book holds prices.
  const perMinute = (Number(usd) * 60) / seconds;
  try {
    return {
      price: found(
        priceKey(item, shape, tier as string | null),
        perMinute,
        from as string | undefined,
      ),
      per: ITEM_PER[item]!,
      labels,
      tier: tier as string | null,
      minimumSeconds: minimum as number,
      incrementSeconds: increment as number,
    };
  } catch (error) {
    return { dropped: error instanceof Error ? error.message : "unlikely price" };
  }
}

/**
 * The prices of a version 2 file RelayRunner can use, each with the entry it came from. Throws when
 * the file as a whole is broken: a top-level field out of place, no prices, one machine listed twice
 * for a day, or one label on two prices for a day.
 */
function readVersion2(
  file: Record<string, unknown>,
): (ReadPrice & { entry: Record<string, unknown> })[] {
  onlyKeys(file, ROOT_KEYS_V2, "file");
  if (file.api !== undefined && !isObject(file.api)) throw new Error("api must be an object");
  if (!Array.isArray(file.prices) || file.prices.length === 0)
    throw new Error("prices must be a list with at least one price");
  const rows: (ReadPrice & { entry: Record<string, unknown> })[] = [];
  const seen = new Set<string>();
  file.prices.forEach((entry: unknown, i) => {
    const row = readPrice(entry);
    if ("dropped" in row) return;
    const day = row.price.from ?? "";
    const key = `${row.price.rate} ${day}`;
    if (seen.has(key))
      throw new Error(`prices[${i}]: ${row.price.rate} is listed twice for the same day`);
    seen.add(key);
    for (const label of row.labels) {
      if (seen.has(`label ${label} ${day}`))
        throw new Error(`prices[${i}]: ${label} is on two prices for the same day`);
      seen.add(`label ${label} ${day}`);
    }
    rows.push({ ...row, entry: entry as Record<string, unknown> });
  });
  return rows;
}

// A version 2 file's prices under their keys (priceKey). Nothing in the price book is keyed so: the
// daily check stores them as listed prices (listedPrices), which price leases and label jobs alike,
// so a version 2 file changes no book price.
function parseVersion2(file: Record<string, unknown>): FoundPrice[] {
  const prices = readVersion2(file).map((row) => row.price);
  if (prices.length === 0) throw new Error("no price RelayRunner can use");
  return prices;
}

// [CONFIRM] How long after a lease ends a provider may take to make its usage final: what its price
// file's `api` block says, at most the ceiling, else the default.
export const FINAL_WITHIN_DEFAULT_SECONDS = 3600;
export const FINAL_WITHIN_CEILING_SECONDS = 24 * 3600;

/** The Provider API facts a version 2 price file's `api` block states. */
export interface PriceFileApi {
  specVersion: string;
  finalWithinSeconds: number;
  maxRuntimeSeconds: number | null;
}

const positive = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

/**
 * A price file's `api` block, read with defaults: null when the file has none, isn't version 2, or
 * names a spec version other than 1.x. Fields it doesn't know are ignored, so a provider can add
 * ones a later minor version reads.
 */
export function priceFileApi(body: string): PriceFileApi | null {
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(file) || file.version !== 2 || !isObject(file.api)) return null;
  const { spec_version: spec } = file.api;
  if (typeof spec !== "string" || !/^1\.\d+$/.test(spec)) return null;
  const within = positive(file.api.usage_final_within_seconds);
  return {
    specVersion: spec,
    finalWithinSeconds:
      within === null
        ? FINAL_WITHIN_DEFAULT_SECONDS
        : Math.min(within, FINAL_WITHIN_CEILING_SECONDS),
    maxRuntimeSeconds: positive(file.api.max_runtime_seconds),
  };
}

/** The machine a listed price is for, as its `shape` states it. */
export interface MachineShape {
  os: string | null;
  arch: string | null;
  cpus: number | null;
  memoryGib: number | null;
}

/**
 * A price listed in a version 2 price file that RelayRunner can use, as the daily check stores it.
 * `entry` is the price exactly as the file wrote it, so a stored copy holds fields RelayRunner
 * doesn't read yet.
 */
export interface ListedPrice {
  /** Its key (priceKey): which machine it prices, such as linux-x64-4cpu-16gib. */
  key: string;
  /** What it prices: machine, or cpu (a vCPU). */
  item: string;
  basis: "fixed" | "allocated";
  /** What `priceUsd` is per, such as machine_minute. */
  unit: string;
  /** USD for one `unit`, as the file writes it. */
  priceUsd: string;
  shape: MachineShape;
  /** Its tier, or null for the standard machine of its shape. */
  tier: string | null;
  /** The runs-on labels it prices, empty for a price leased only through the Provider API. */
  labels: string[];
  minimumSeconds: number;
  incrementSeconds: number;
  /** The day it takes effect, or null for an undated price. */
  from: string | null;
  /** Dollars a minute of one `per`: the whole machine, or one of its vCPUs. */
  usdPerMinute: number;
  per: "runner" | "vcpu";
  entry: Record<string, unknown>;
}

/** A listed price for a `machine`, as a Provider API lease is priced from it. */
export interface MachinePrice extends Omit<
  ListedPrice,
  "item" | "unit" | "labels" | "usdPerMinute" | "per"
> {
  item: "machine";
  unit: "machine_minute" | "machine_second";
}

/**
 * Every price of a version 2 price file RelayRunner can use, dated or not, in file order. Null when
 * the body isn't a version 2 file; throws when the file as a whole is broken, as the daily check
 * ignores it then.
 */
export function listedPrices(body: string): ListedPrice[] | null {
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(file) || file.version !== 2) return null;
  return readVersion2(file).map((read) => toListed(read, read.entry));
}

/**
 * One price as a version 2 file writes it, read as the daily check reads it, or null when
 * RelayRunner can't use it. For a stored copy (provider_listed_price.entry).
 */
export function listedPrice(entry: Record<string, unknown>): ListedPrice | null {
  const read = readPrice(entry);
  return "dropped" in read ? null : toListed(read, entry);
}

function toListed(read: ReadPrice, entry: Record<string, unknown>): ListedPrice {
  const shape = entry.shape as Record<string, unknown>;
  return {
    key: read.price.rate,
    item: entry.item as string,
    basis: entry.basis as ListedPrice["basis"],
    unit: entry.unit as string,
    priceUsd: entry.price_usd as string,
    shape: {
      os: typeof shape.os === "string" ? shape.os : null,
      arch: typeof shape.arch === "string" ? shape.arch : null,
      cpus: positive(shape.cpus),
      memoryGib: positive(shape.memory_gib),
    },
    tier: read.tier,
    labels: read.labels,
    minimumSeconds: read.minimumSeconds,
    incrementSeconds: read.incrementSeconds,
    from: read.price.from ?? null,
    usdPerMinute: read.price.usd,
    per: read.per,
    entry,
  };
}

/** A listed price RelayRunner stored, with the first and last time the daily check read it. */
export interface StoredPrice {
  price: ListedPrice;
  firstReadAt: number;
  lastReadAt: number;
}

/**
 * The prices a provider's file listed at `at` (epoch ms), from what the daily check stored: those of
 * its last read at or before `at` (the earliest read, for a time before any), each key at its latest
 * dated price from that day or before, else its undated one. `readAt` is the provider's last read
 * (price_check.prices_read_at), which may have listed nothing RelayRunner can use.
 */
export function pricesAt(stored: StoredPrice[], readAt: number, at: number): ListedPrice[] {
  // A price is in every read from its first to its last, so the reads that changed what was listed
  // are among these times.
  const reads = [
    ...new Set([readAt, ...stored.flatMap((each) => [each.firstReadAt, each.lastReadAt])]),
  ].sort((a, b) => a - b);
  const read = reads.findLast((time) => time <= at) ?? reads[0]!;
  const day = dayOf(new Date(at));
  const byKey = new Map<string, ListedPrice>();
  for (const { price, firstReadAt, lastReadAt } of stored) {
    if (firstReadAt > read || lastReadAt < read) continue;
    if (price.from !== null && price.from > day) continue;
    // An undated price counts as the earliest, so a dated price that has started replaces it.
    const kept = byKey.get(price.key);
    if (!kept || (price.from ?? "") >= (kept.from ?? "")) byKey.set(price.key, price);
  }
  return [...byKey.values()];
}

/** The `machine` prices among listed prices, as a Provider API lease is priced from them. */
export const machinePricesOf = (listed: ListedPrice[]): MachinePrice[] =>
  listed.flatMap(({ labels: _labels, usdPerMinute: _usd, per: _per, ...price }) =>
    price.item === "machine" ? [price as MachinePrice] : [],
  );

// The os and arch a runner platform runs, as a price file's shape writes them.
const PLATFORM_SHAPE: Record<string, { os: string; arch: string }> = {
  linux: { os: "linux", arch: "x64" },
  arm: { os: "linux", arch: "arm64" },
  windows: { os: "windows", arch: "x64" },
  "windows-arm": { os: "windows", arch: "arm64" },
  macos: { os: "macos", arch: "arm64" },
  "macos-intel": { os: "macos", arch: "x64" },
};

/**
 * The runs-on label a relay asking for a platform and at least `vcpus` vCPUs gets at a label
 * provider with a price file: a label of the cheapest standard (untiered) listed machine of that
 * platform with at least that many vCPUs, the smaller machine on a tie. Null when the file lists
 * none, so the Router skips the provider for the job.
 */
export function listedLabelFor(
  listed: ListedPrice[],
  platform: string,
  vcpus: number,
): string | null {
  const shape = PLATFORM_SHAPE[platform];
  if (!shape) return null;
  const fits = listed.flatMap((price) => {
    const cpus = price.shape.cpus;
    if (
      price.tier !== null ||
      !price.labels.length ||
      price.shape.os !== shape.os ||
      price.shape.arch !== shape.arch ||
      cpus === null ||
      cpus < vcpus
    )
      return [];
    const usd = price.per === "runner" ? price.usdPerMinute : price.usdPerMinute * cpus;
    return [{ label: price.labels[0]!, usd, cpus }];
  });
  fits.sort((a, b) => a.usd - b.usd || a.cpus - b.cpus);
  return fits[0]?.label ?? null;
}

/**
 * Dollars a minute of a runs-on label at a provider with a price file. In order: the listed price
 * that names the label; the price our label parser (labels.ts) maps the label to, through our
 * copy's key for that rate; else the standard (untiered) price for exactly the machine the label
 * names, by its platform and vCPUs. Per-vCPU prices are multiplied by the parsed vCPUs first. Null
 * when none is listed, so the job goes unpriced rather than priced from code.
 */
export function listedLabelRate(
  listed: ListedPrice[],
  provider: string,
  label: string,
): number | null {
  const lower = label.toLowerCase();
  // The machine our label parser reads the label as (labels.ts): its vCPUs, as the book counts
  // them, and the key our copy prices it at.
  const sized = labelRate(provider as ProviderId, lower);
  const vcpus = sized?.vcpus ?? runnerSize(provider, lower)?.vcpus ?? null;
  const cost = (price: ListedPrice) => {
    if (price.per === "runner") return price.usdPerMinute;
    const cpus = sized?.vcpus ?? price.shape.cpus ?? vcpus;
    return cpus === null ? null : price.usdPerMinute * cpus;
  };
  const named = listed.find((price) => price.labels.some((each) => each.toLowerCase() === lower));
  if (named) return cost(named);
  const key = sized ? copyKeys(provider).get(sized.rate) : undefined;
  const copied = key ? listed.find((price) => price.key === key) : undefined;
  if (copied) return cost(copied);
  const platform = runnerPlatform(provider, lower);
  const shape = platform ? PLATFORM_SHAPE[platform] : undefined;
  if (!shape || vcpus === null) return null;
  const costs = listed
    .filter(
      (price) =>
        price.tier === null &&
        price.shape.os === shape.os &&
        price.shape.arch === shape.arch &&
        price.shape.cpus === vcpus,
    )
    .map(cost)
    .filter((usd): usd is number => usd !== null);
  return costs.length ? Math.min(...costs) : null;
}

/** What the daily check stored for one provider's price file: its prices and its last read. */
export interface StoredPriceFile {
  readAt: number;
  prices: StoredPrice[];
  /**
   * Whose file the last read was: the provider's own, or our copy of it (catalogListedPrices),
   * which the check stores for a provider that publishes no version 2 file of its own.
   */
  source: PriceFileSource;
}

/** Whose price file a stored read came from: the provider's own, or our copy in the catalog. */
export type PriceFileSource = "provider" | "catalog";

/**
 * The prices our own copy of a provider's price file lists (its prices.json, a version 2 price
 * file), as the daily check reads them for a provider that publishes no version 2 file of its own
 * (none, a version 1 file, or one that can't be read). Null when it has no prices.json.
 */
export function catalogListedPrices(provider: string): ListedPrice[] | null {
  const prices = ourCopy(provider);
  if (!prices) return null;
  return listedPrices(JSON.stringify(priceFileOf(prices)));
}

// Each rate our copy of a provider's prices names, by the price key it prices: the machine (and
// tier) our label parser's rate stands for, so not the lease-only ones. Built on first use for each
// provider.
const copyKeysCache = new Map<string, Map<string, string>>();
function copyKeys(provider: string): Map<string, string> {
  let keys = copyKeysCache.get(provider);
  if (keys) return keys;
  keys = new Map();
  const prices = ourCopy(provider);
  for (const entry of prices?.prices ?? []) {
    if (leaseOnly(entry, prices!.prices)) continue;
    const file = priceFileOf({ ...prices!, prices: [entry] });
    const [price] = listedPrices(JSON.stringify(file)) ?? [];
    if (price) keys.set(entry.rate, price.key);
  }
  copyKeysCache.set(provider, keys);
  return keys;
}

/**
 * The book prices a stored copy of ours (source catalog) gives a provider: each price its last read
 * lists, under the rate our copy names it by, from its own `from` day. Our copy's days hold whenever
 * the check read them, so a fix to an old price applies to jobs from that day on.
 */
export function storedCopyBookPrices(provider: string, file: StoredPriceFile): BookPrice[] {
  const rates = new Map([...copyKeys(provider)].map(([rate, key]) => [key, rate]));
  return file.prices.flatMap(({ price, firstReadAt, lastReadAt }) => {
    if (firstReadAt > file.readAt || lastReadAt < file.readAt) return [];
    const rate = rates.get(price.key);
    if (!rate) return [];
    // A minute's price as written, as our copy's book prices are (bookPricesOf).
    const usd = price.unit.endsWith("_minute")
      ? Number(price.priceUsd)
      : Number(price.priceUsd) * 60;
    return [
      {
        provider,
        rate,
        usd,
        from: price.from ?? dayOf(new Date(firstReadAt)),
      },
    ];
  });
}

/** Where our copy of a provider's price file lives, as the check names it in a finding. */
export const catalogPriceFileUrl = (provider: string) =>
  `providers/catalog/${provider}/prices.json`;

/**
 * A provider's stored price file as the provider pages show prices: each machine its last read
 * lists, by key, with every price the check has read for it, oldest first. An undated price counts
 * from the day it was first read. Our copy's lease-only prices are left out.
 */
export function listedRatePrices(file: StoredPriceFile): RatePrices[] {
  const read = file.prices.filter(
    ({ firstReadAt, lastReadAt }) => firstReadAt <= file.readAt && lastReadAt >= file.readAt,
  );
  const all = read.map(({ price }) => price);
  const inRead = read.filter(({ price }) => file.source !== "catalog" || !leaseOnly(price, all));
  const keys = [...new Set(inRead.map(({ price }) => price.key))].sort();
  return keys.map((key) => {
    const byDay = new Map<string, { usd: number; from: string }>();
    for (const { price, firstReadAt } of file.prices) {
      if (price.key !== key) continue;
      const from = price.from ?? dayOf(new Date(firstReadAt));
      byDay.set(from, { usd: price.usdPerMinute, from });
    }
    const per = inRead.find(({ price }) => price.key === key)!.price.per;
    return {
      rate: key,
      per,
      history: [...byDay.values()].sort((a, b) => a.from.localeCompare(b.from)),
    };
  });
}

/**
 * A book that prices the labels of each provider with a stored price file from that file alone
 * (listedLabelRate at the prices listed when the job ran), so listRate never falls back to code
 * for them.
 */
export function withListedPrices(
  book: PriceBook,
  files: ReadonlyMap<string, StoredPriceFile>,
): PriceBook {
  if (!files.size) return book;
  const changes = new Set(book.changes);
  for (const { readAt, prices } of files.values()) {
    changes.add(readAt);
    for (const { price, firstReadAt, lastReadAt } of prices) {
      changes.add(firstReadAt).add(lastReadAt);
      if (price.from !== null) changes.add(dayMs(price.from));
    }
  }
  return {
    ...book,
    changes: [...changes].sort((a, b) => a - b),
    listedRate(provider, label, at) {
      const file = files.get(provider);
      if (!file) return undefined;
      return listedLabelRate(pricesAt(file.prices, file.readAt, at), provider, label);
    },
  };
}

/**
 * Whether a listed price's machine fits what a lease asked for: the same os and arch, and at least
 * the cpus and memory it named. A price that leaves cpus or memory out fits any amount.
 */
export function shapeFits(
  machine: MachineShape,
  want: { os: string; arch: string; cpus?: number; memoryGib?: number },
): boolean {
  return (
    machine.os === want.os &&
    machine.arch === want.arch &&
    (want.cpus === undefined || machine.cpus === null || machine.cpus >= want.cpus) &&
    (want.memoryGib === undefined ||
      machine.memoryGib === null ||
      machine.memoryGib >= want.memoryGib)
  );
}

export const priceFileSource = (provider: string, url: string): PriceSource => ({
  provider,
  url,
  page: url,
  parse: (body) => parsePriceFile(provider, body),
  fromProvider: true,
});

const SAMPLE_PRICES = [
  {
    label: "example-4vcpu-ubuntu-2404",
    usd: "0.006",
    os: "linux",
    arch: "x64",
    cpus: 4,
    memoryGib: 16,
  },
  {
    label: "example-4vcpu-ubuntu-2404-arm",
    usd: "0.005",
    os: "linux",
    arch: "arm64",
    cpus: 4,
    memoryGib: 16,
  },
] as const;

/**
 * A version 2 price file to show a provider, filled with up to three of its own current prices
 * whose machine its labels describe, or with sample prices when none do.
 */
export function priceFileExample(provider: string, prices: RatePrices[]) {
  const own = prices.flatMap(({ rate, history }) => {
    const usd = priceAt(history)?.usd;
    const platform = runnerPlatform(provider, rate);
    const shape = platform === null ? undefined : PLATFORM_SHAPE[platform];
    const size = runnerSize(provider, rate);
    if (usd === undefined || !shape || !size) return [];
    return [
      { label: rate, usd: String(usd), ...shape, cpus: size.vcpus, memoryGib: size.memoryGb },
    ];
  });
  const rows = own.length > 0 ? own.slice(0, 3) : SAMPLE_PRICES;
  return {
    $schema: "https://relayrunner.dev/schemas/runner-prices.json",
    version: 2,
    prices: rows.map(({ label, usd, os, arch, cpus, memoryGib }) => ({
      labels: [label],
      item: "machine",
      basis: "fixed",
      unit: "machine_minute",
      price_usd: usd,
      shape: { os, arch, cpus, ...(memoryGib === undefined ? {} : { memory_gib: memoryGib }) },
    })),
  };
}

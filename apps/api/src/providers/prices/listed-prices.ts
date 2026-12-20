// The prices providers' version 2 price files list, as the daily check stored them
// (provider_listed_price, price_check.prices_read_at). Everything that prices from a provider's
// file reads them here: the file itself is read live only by the check (price-check.ts).
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import {
  labelForSize,
  listedLabelFor,
  listedLabelRate,
  listedPrice,
  listedRatePrices,
  type PriceBook,
  type RatePrices,
  ratePrices,
  type PriceFileApi,
  pricesAt,
  type StoredPrice,
  type StoredPriceFile,
} from "@relayrunner/providers";
import { and, eq, gte, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { cloudProviderFor } from "../catalog/cloud-providers.ts";
import { cachedRead } from "../../d1-cache.ts";

/**
 * Each provider's stored price file, for the providers whose last read file was version 2 (all of
 * them, or only `provider`). A provider whose file is version 1, a page, or unread has none.
 *
 * Our copies of providers' files (source catalog) are left out unless `withCopies`: only lease
 * pricing reads them for now. Label jobs, the provider pages and the Router keep the book for a
 * provider with no file of its own until the book goes.
 */
export async function readStoredPriceFiles(
  db: Db,
  provider?: string,
  { withCopies = false }: { withCopies?: boolean } = {},
): Promise<Map<string, StoredPriceFile>> {
  const check = schema.priceCheck;
  const reads = await db
    .select({ provider: check.provider, readAt: check.pricesReadAt, source: check.pricesSource })
    .from(check)
    .where(
      and(
        provider ? eq(check.provider, provider) : undefined,
        isNotNull(check.pricesReadAt),
        withCopies ? undefined : or(isNull(check.pricesSource), ne(check.pricesSource, "catalog")),
      ),
    );
  if (!reads.length) return new Map();
  const listed = schema.providerListedPrice;
  const rows = await db
    .select({
      provider: listed.provider,
      entry: listed.entry,
      firstReadAt: listed.firstReadAt,
      lastReadAt: listed.lastReadAt,
    })
    .from(listed)
    .where(
      and(
        inArray(
          listed.provider,
          reads.map((read) => read.provider),
        ),
        isNotNull(listed.lastReadAt),
      ),
    );
  const files = new Map<string, StoredPriceFile>(
    reads.map((read) => [
      read.provider,
      { readAt: read.readAt!.getTime(), prices: [], source: read.source ?? "provider" },
    ]),
  );
  for (const row of rows) {
    // Stored as the check read it, so it reads again unless the format has since moved on.
    const price = listedPrice(row.entry);
    if (!price) continue;
    const stored: StoredPrice = {
      price,
      firstReadAt: row.firstReadAt.getTime(),
      lastReadAt: row.lastReadAt!.getTime(),
    };
    files.get(row.provider)?.prices.push(stored);
  }
  return files;
}

const storedFilesCache = cachedRead(
  "stored price files",
  (db) => readStoredPriceFiles(db),
  () => new Map<string, StoredPriceFile>(),
);

/** readStoredPriceFiles for every provider, cached per isolate (d1-cache.ts), for the Router. */
export const loadStoredPriceFiles = storedFilesCache.load;

/** Drops this isolate's cached stored price files, after the check or an operator changes them. */
export const forgetStoredPriceFiles = storedFilesCache.forget;

/** The Provider API facts (`api` block) of the provider's last read price file, or null. */
export async function storedApiTerms(db: Db, provider: string): Promise<PriceFileApi | null> {
  const [row] = await db
    .select({ api: schema.priceCheck.api })
    .from(schema.priceCheck)
    .where(eq(schema.priceCheck.provider, provider))
    .limit(1);
  return row?.api ?? null;
}

/**
 * Puts the read the 2x guard held for `provider` in force, as an operator approving one of its
 * findings does: its prices become the ones last read, as of when it was read, and its findings go.
 * False when nothing is held.
 */
export async function applyHeldRead(db: Db, provider: string): Promise<boolean> {
  const [check] = await db
    .select({ held: schema.priceCheck.held })
    .from(schema.priceCheck)
    .where(eq(schema.priceCheck.provider, provider))
    .limit(1);
  const held = check?.held;
  if (!held) return false;
  const at = new Date(held.at);
  const listed = schema.providerListedPrice;
  const ids = held.ids.length ? held.ids : [""];
  await db.batch([
    // A price first listed in a held read starts when the read went in force, not when it was held,
    // so a job that ran in between keeps the price it ran at.
    db
      .update(listed)
      .set({ firstReadAt: at })
      .where(and(inArray(listed.id, ids), isNull(listed.lastReadAt))),
    db.update(listed).set({ lastReadAt: at }).where(inArray(listed.id, ids)),
    db
      .update(schema.priceCheck)
      .set({ pricesReadAt: at, pricesSource: held.source ?? "provider", api: held.api, held: null })
      .where(eq(schema.priceCheck.provider, provider)),
    db
      .delete(schema.priceFinding)
      .where(
        and(
          eq(schema.priceFinding.provider, provider),
          isNotNull(schema.priceFinding.listedPriceId),
        ),
      ),
  ]);
  forgetStoredPriceFiles();
  return true;
}

/** A label provider's runs-on labels that jobs used and no stored price covers. */
export interface UnpricedLabels {
  provider: string;
  labels: string[];
}

/**
 * The labels jobs that finished in the last day asked a label provider for that its stored price
 * file prices neither by name nor by machine (listedLabelRate), so those jobs went unpriced. For the
 * daily check's digest. A Provider API provider (its file has an `api` block) is left out: its
 * leases are priced by machine, not label.
 */
export async function unpricedLabels(
  db: Db,
  providers: readonly CatalogProvider[],
  now: Date,
): Promise<UnpricedLabels[]> {
  const [files, apis] = await Promise.all([
    readStoredPriceFiles(db),
    db
      .select({ provider: schema.priceCheck.provider })
      .from(schema.priceCheck)
      .where(isNotNull(schema.priceCheck.api)),
  ]);
  for (const { provider } of apis) files.delete(provider);
  if (!files.size) return [];
  const jobs = await db
    .select({ labels: schema.jobTiming.labels, completedAt: schema.jobTiming.completedAt })
    .from(schema.jobTiming)
    .where(gte(schema.jobTiming.completedAt, new Date(now.getTime() - DAY_MS)));
  const unpriced = new Map<string, Set<string>>();
  for (const job of jobs) {
    const runner = cloudProviderFor(
      job.labels.map((label) => label.toLowerCase()),
      providers,
    );
    const file = runner && files.get(runner.id);
    if (!runner || !file) continue;
    const listed = pricesAt(file.prices, file.readAt, job.completedAt!.getTime());
    if (listedLabelRate(listed, runner.id, runner.label) !== null) continue;
    unpriced.set(runner.id, (unpriced.get(runner.id) ?? new Set()).add(runner.label));
  }
  return [...unpriced]
    .map(([provider, labels]) => ({ provider, labels: [...labels].sort() }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A provider's prices as its pages show them: its stored price file's listed prices when it has
 * one, else the book's rates.
 */
export function providerPrices(
  book: PriceBook,
  files: ReadonlyMap<string, StoredPriceFile>,
  provider: string,
): RatePrices[] {
  const file = files.get(provider);
  return file ? listedRatePrices(file) : ratePrices(book, provider);
}

/**
 * The Linux x64 label of a provider's machine with at least `vcpus` vCPUs, as an evaluation runs
 * it: one its stored price file lists when it has one (listedLabelFor), else the size table's.
 */
export function providerLabelForSize(
  files: ReadonlyMap<string, StoredPriceFile>,
  provider: string,
  vcpus: number,
  at = Date.now(),
): string | null {
  const file = files.get(provider);
  if (!file) return labelForSize(provider, vcpus, 0);
  return listedLabelFor(pricesAt(file.prices, file.readAt, at), "linux", vcpus);
}

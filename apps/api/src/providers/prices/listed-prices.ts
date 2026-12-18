// The prices providers' version 2 price files list, as the daily check stored them
// (provider_listed_price, price_check.prices_read_at). Everything that prices from a provider's
// file reads them here: the file itself is read live only by the check (price-check.ts).
import {
  listedPrice,
  type PriceFileApi,
  type StoredPrice,
  type StoredPriceFile,
} from "@relayrunner/providers";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";

/**
 * Each provider's stored price file, for the providers whose last read file was version 2 (all of
 * them, or only `provider`). A provider whose file is version 1, a page, or unread has none.
 */
export async function readStoredPriceFiles(
  db: Db,
  provider?: string,
): Promise<Map<string, StoredPriceFile>> {
  const check = schema.priceCheck;
  const reads = await db
    .select({ provider: check.provider, readAt: check.pricesReadAt })
    .from(check)
    .where(
      provider
        ? and(eq(check.provider, provider), isNotNull(check.pricesReadAt))
        : isNotNull(check.pricesReadAt),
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
    reads.map((read) => [read.provider, { readAt: read.readAt!.getTime(), prices: [] }]),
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

/** The Provider API facts (`api` block) of the provider's last read price file, or null. */
export async function storedApiTerms(db: Db, provider: string): Promise<PriceFileApi | null> {
  const [row] = await db
    .select({ api: schema.priceCheck.api })
    .from(schema.priceCheck)
    .where(eq(schema.priceCheck.provider, provider))
    .limit(1);
  return row?.api ?? null;
}

/**
 * The daily price check (a cron in wrangler.jsonc). Reads each provider's price page
 * (PRICE_SOURCES in @relayrunner/providers), or the price file the provider publishes when an
 * operator set one in Admin › Providers, and finds each price that differs from the one jobs are
 * priced at. A change from a provider's own file applies at once when it passes autoApplies; any
 * other change is saved as a price_finding, for an operator to approve into provider_price or
 * dismiss in Admin → Prices. The prices a version 2 file lists are also stored as read
 * (provider_listed_price, with when each was last read), so price files are read live only here.
 * Tells operators (src/operator/notify.ts) when it finds a change, or a page stops reading or reads
 * again.
 */
import {
  dayMs,
  dayOf,
  type FoundPrice,
  isRate,
  PRICE_SOURCES,
  type PriceBook,
  type ListedPrice,
  listedPrices,
  type PriceFileApi,
  priceFileApi,
  priceFileSource,
  type PriceSource,
  providerName,
  rateText,
} from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../../db/index.ts";
import { dashboardUrl } from "../../email.ts";
import { esc, notifyOperators, slackLink } from "../../operator/notify.ts";
import type { PriceFailure, PriceRecovery } from "@relayrunner/email";
import type { Env } from "../../env.ts";
import { forgetPriceBook, readPriceBook } from "./prices.ts";
import { loadCatalog } from "../catalog/provider-catalog.ts";
import { errorMessage } from "../../errors.ts";
import { listedPriceId } from "../../sandboxes/provider-api-store.ts";
import { log } from "../../log.ts";

const FETCH_TIMEOUT_MS = 15_000;

type Finding = typeof schema.priceFinding.$inferSelect;

export interface PriceCheckResult {
  provider: string;
  /** The page or price file read. */
  url: string;
  /** Why the page couldn't be read, or null. */
  error: string | null;
  /** New findings saved this run. */
  found: Finding[];
  /** Changes from the provider's own price file that applied without an operator. */
  applied: Finding[];
  /**
   * The prices the provider's version 2 price file lists, as read, stored whatever the book makes
   * of them; null when nothing was read or the file isn't version 2.
   */
  listed: ListedPrice[] | null;
  /** The file's Provider API facts (`api` block), kept with its prices; null without one. */
  api: PriceFileApi | null;
}

/** Who a book price from a provider's price file is recorded as created by. */
export const PRICE_FILE_AUTHOR = "price file";

// How far a provider's own file can move a price before an operator has to look: catches a typo
// like a missing zero, not a real price change.
const MAX_STEP = 2;

const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;

async function fetchBody(source: PriceSource, fetcher: typeof fetch): Promise<string> {
  const response = await fetcher(source.url, {
    headers: { "user-agent": "RelayRunner price check (+https://relayrunner.dev)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`answered ${response.status}`);
  return response.text();
}

/**
 * The prices that still say something. A file announces a change by listing the new price with its
 * `from` day next to the current, undated one, and often keeps both once that day comes. From then
 * on the undated price is out of date: read as today's price, it would put the old price back.
 */
function inEffect(prices: FoundPrice[], today: string): FoundPrice[] {
  const started = new Set(
    prices.filter((price) => price.from && price.from <= today).map((price) => price.rate),
  );
  return prices.filter((price) => price.from || !started.has(price.rate));
}

/** A price that differs from the book, with what jobs are priced at on its day now. */
interface Change {
  finding: Finding;
  current: number | null;
}

/**
 * The prices on a page that differ from the book and weren't found before (pending or dismissed).
 * A dated price (Ubicloud lists its whole history) is checked on its own day, an undated one
 * against now.
 */
function newFindings(
  source: PriceSource,
  prices: FoundPrice[],
  book: PriceBook,
  earlier: Finding[],
  now: Date,
): Change[] {
  const { provider } = source;
  const today = dayOf(now);
  return prices.flatMap((price): Change[] => {
    if (!isRate(provider, price.rate)) return [];
    const current = book.usd(provider, price.rate, price.from ? dayMs(price.from) : now.getTime());
    if (current !== null && same(current, price.usd)) return [];
    const seen = earlier.some(
      (row) =>
        row.provider === provider &&
        row.rate === price.rate &&
        same(row.usd, price.usd) &&
        (!price.from || row.from === price.from),
    );
    if (seen) return [];
    const finding = {
      id: crypto.randomUUID(),
      provider,
      rate: price.rate,
      usd: price.usd,
      from: price.from ?? today,
      source: source.page,
      foundAt: now,
      dismissedAt: null,
    };
    return [{ finding, current }];
  });
}

/**
 * Whether a change from a provider's own price file applies without an operator: it starts today or
 * later, so no job already priced changes, and it moves the price by less than MAX_STEP either way.
 * A first price for a rate that has none applies too.
 */
function autoApplies({ finding, current }: Change, today: string): boolean {
  if (finding.from < today) return false;
  if (current === null) return true;
  const step = finding.usd / current;
  return step <= MAX_STEP && step >= 1 / MAX_STEP;
}

/**
 * What the check reads: each provider's price file where an operator set one, which takes the place
 * of the page RelayRunner reads for it otherwise, then the pages for every other provider.
 */
function priceSources(files: { id: string; priceUrl?: string }[]): PriceSource[] {
  const fromFiles = files.flatMap(({ id, priceUrl }) =>
    priceUrl ? [priceFileSource(id, priceUrl)] : [],
  );
  const withFile = new Set(fromFiles.map((source) => source.provider));
  return [...fromFiles, ...PRICE_SOURCES.filter((source) => !withFile.has(source.provider))];
}

/**
 * Checks every price page, or only `only`'s (a provider pressing Check now on its Provider page),
 * saves what changed, and emails operators about anything new.
 */
export async function checkPrices(
  env: Env,
  now = new Date(),
  fetcher: typeof fetch = fetch,
  only?: string,
): Promise<PriceCheckResult[]> {
  const db = createDb(env.DB);
  const [book, earlier, lastChecks, catalog] = await Promise.all([
    readPriceBook(db),
    db
      .select()
      .from(schema.priceFinding)
      .where(only ? eq(schema.priceFinding.provider, only) : undefined),
    db
      .select()
      .from(schema.priceCheck)
      .where(only ? eq(schema.priceCheck.provider, only) : undefined),
    loadCatalog(db),
  ]);
  const today = dayOf(now);

  const results = await Promise.all(
    priceSources(catalog)
      .filter((source) => !only || source.provider === only)
      .map(async (source): Promise<PriceCheckResult> => {
        const { provider, url } = source;
        const result: PriceCheckResult = {
          provider,
          url,
          error: null,
          found: [],
          applied: [],
          listed: null,
          api: null,
        };
        try {
          const body = await fetchBody(source, fetcher);
          // A whole file that's broken throws here, so its prices are only kept when the file reads.
          if (source.fromProvider) {
            result.listed = listedPrices(body);
            result.api = priceFileApi(body);
          }
          const prices = inEffect(source.parse(body), today);
          for (const change of newFindings(source, prices, book, earlier, now)) {
            const auto = source.fromProvider && autoApplies(change, today);
            (auto ? result.applied : result.found).push(change.finding);
          }
        } catch (error) {
          result.error = errorMessage(error);
        }
        return result;
      }),
  );

  // A provider with neither a price file nor a page to read has nothing to check.
  if (!results.length) return [];
  const found = results.flatMap((result) => result.found);
  const applied = results.flatMap((result) => result.applied);
  const stored = await Promise.all(results.map((result) => storedPrices(result, now)));
  const [first, ...rest] = [
    ...results.map(({ provider, error, listed, api }) => {
      // Prices read now are in force; a file read without prices has none; a failed read keeps the
      // prices it last read.
      const read =
        listed !== null
          ? { pricesReadAt: now, api }
          : error === null
            ? { pricesReadAt: null, api: null }
            : {};
      return db
        .insert(schema.priceCheck)
        .values({ provider, checkedAt: now, error, ...read })
        .onConflictDoUpdate({
          target: schema.priceCheck.provider,
          set: { checkedAt: now, error, ...read },
        });
    }),
    ...stored.flat().map((price) =>
      db
        .insert(schema.providerListedPrice)
        .values(price)
        .onConflictDoUpdate({
          target: schema.providerListedPrice.id,
          set: { lastReadAt: now },
        }),
    ),
    // A statement a row keeps each under D1's bound-parameter limit.
    ...found.map((finding) => db.insert(schema.priceFinding).values(finding)),
    // A provider can change a price its file set for a day still to come, so its newest one wins.
    // A row an operator recorded for that day stays.
    ...applied.map(({ id, provider, rate, usd, from, source }) =>
      db
        .insert(schema.providerPrice)
        .values({ id, provider, rate, usd, from, source, createdBy: PRICE_FILE_AUTHOR })
        .onConflictDoUpdate({
          target: [
            schema.providerPrice.provider,
            schema.providerPrice.rate,
            schema.providerPrice.from,
          ],
          set: { usd, source, createdAt: now },
          setWhere: eq(schema.providerPrice.createdBy, PRICE_FILE_AUTHOR),
        }),
    ),
  ];
  await db.batch([first!, ...rest]);
  if (applied.length) forgetPriceBook();

  log.info("provider.price_check", "price check", {
    found: found.length,
    applied: applied.map(({ provider, rate, usd, from }) => ({ provider, rate, usd, from })),
    failed: results.filter((r) => r.error).map(({ provider, error }) => ({ provider, error })),
  });
  // A hidden provider (a test cloud, or one still being set up) shows its prices and errors only in
  // its console, so operators hear about the listed ones.
  const hidden = new Set(catalog.filter((p) => p.status === "hidden").map((p) => p.id));
  const listed = (row: { provider: string }) => !hidden.has(row.provider);
  const dashboard = dashboardUrl(env);
  const changes = found.filter(listed);
  const autoApplied = applied.filter(listed);
  // A page that stops reading is news once, and so is reading again; in between it shows on the
  // admin page.
  const failures: PriceFailure[] = [];
  const recovered: PriceRecovery[] = [];
  for (const { provider, url, error } of results.filter(listed)) {
    const last = lastChecks.find((check) => check.provider === provider);
    // News only when it changed: stopped reading, or reads again.
    const wasFailing = Boolean(last?.error);
    if (wasFailing === (error !== null)) continue;
    const consoleUrl = `${dashboard}/provider/${encodeURIComponent(provider)}/pricing`;
    const name = providerName(provider);
    if (error === null) {
      recovered.push({ name, id: provider, consoleUrl });
      continue;
    }
    // Only a page that read last time is news, so the last check is when it last read.
    const lastRead = last
      ? `${last.checkedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`
      : "never (first check)";
    failures.push({ name, id: provider, url, error, lastRead, consoleUrl });
  }
  if (changes.length || autoApplied.length || failures.length || recovered.length) {
    const news = changes.length || autoApplied.length || failures.length;
    await notifyOperators(env, {
      kind: "price-check",
      slack: priceCheckSlack(dashboard, changes, autoApplied, failures, recovered),
      emails: [
        ...(news
          ? [
              {
                template: "price-check" as const,
                context: { changes, applied: autoApplied, failures },
              },
            ]
          : []),
        // One each, so each answers its own "stopped reading" conversation.
        ...recovered.map((page) => ({
          template: "price-check" as const,
          context: { recovered: page },
        })),
      ],
    });
  }
  return results;
}

/** The provider_listed_price rows a read's version 2 prices are stored as. */
async function storedPrices({ provider, listed }: PriceCheckResult, now: Date) {
  return Promise.all(
    (listed ?? []).map(async (price) => ({
      id: await listedPriceId(provider, price.entry),
      provider,
      priceKey: price.key,
      item: price.item,
      basis: price.basis,
      unit: price.unit,
      priceUsd: price.priceUsd,
      minimumSeconds: price.minimumSeconds,
      incrementSeconds: price.incrementSeconds,
      tier: price.tier,
      from: price.from,
      entry: price.entry,
      firstReadAt: now,
      lastReadAt: now,
    })),
  );
}

/** The price check's news as one Slack message, with the same links as its email. */
function priceCheckSlack(
  dashboard: string,
  found: Finding[],
  applied: Finding[],
  failures: PriceFailure[],
  recovered: PriceRecovery[],
) {
  const change = ({ provider, rate, usd, from }: Finding) =>
    `• ${esc(providerName(provider))} ${esc(rate)}: ${rateText(usd)} from ${from}`;
  const lines: string[] = [];
  if (found.length)
    lines.push(
      `:label: Prices waiting for approval (${slackLink(`${dashboard}/admin/prices`, "review them")}):`,
      ...found.map(change),
    );
  if (applied.length)
    lines.push(":label: Applied from the providers' own price files:", ...applied.map(change));
  for (const { name, id, url, error, lastRead, consoleUrl } of failures)
    lines.push(
      `:warning: *${esc(name)}* (\`${esc(id)}\`) prices stopped reading: ${esc(error)}. Checked ${slackLink(url, url)}, last read ${lastRead}. ${slackLink(consoleUrl, "Open its Pricing page")}`,
    );
  for (const { name, id, consoleUrl } of recovered)
    lines.push(
      `:white_check_mark: *${esc(name)}* (\`${esc(id)}\`) prices read again. ${slackLink(consoleUrl, "Open its Pricing page")}`,
    );
  return lines.join("\n");
}

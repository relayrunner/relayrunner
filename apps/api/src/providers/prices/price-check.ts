/**
 * The daily price check (a cron in wrangler.jsonc). Reads each provider's price page
 * (PRICE_SOURCES in @relayrunner/providers), or the price file the provider publishes when an
 * operator set one in Admin › Providers, and finds each price that differs from the one jobs are
 * priced at. A change from a provider's own file applies at once when it passes autoApplies; any
 * other change is saved as a price_finding, for an operator to approve into provider_price or
 * dismiss in Admin → Prices. The prices a version 2 file lists are also stored as read
 * (provider_listed_price, with when each was last read), so price files are read live only here.
 * A provider that publishes no version 2 file of its own gets our copy of one stored the same way
 * (providers/catalog/<id>/prices.json, source catalog), under the same 2x guard.
 * Tells operators (src/operator/notify.ts) when it finds a change, or a page stops reading or reads
 * again.
 */
import {
  catalogListedPrices,
  catalogPriceFileUrl,
  dayMs,
  dayOf,
  type FoundPrice,
  isRate,
  PRICE_SOURCES,
  type PriceBook,
  type ListedPrice,
  listedPrices,
  pricesAt,
  type PriceFileApi,
  type PriceFileSource,
  priceFileApi,
  priceFileSource,
  type PriceSource,
  providerName,
  type StoredPriceFile,
  rateText,
} from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../../db/index.ts";
import { dashboardUrl } from "../../email.ts";
import { esc, notifyOperators, slackLink } from "../../operator/notify.ts";
import type { PriceFailure, PriceRecovery, UnpricedLabelsNews } from "@relayrunner/email";
import type { Env } from "../../env.ts";
import { forgetPriceBook, readPriceBook } from "./prices.ts";
import { forgetStoredPriceFiles, readStoredPriceFiles, unpricedLabels } from "./listed-prices.ts";
import { loadCatalog } from "../catalog/provider-catalog.ts";
import { errorMessage } from "../../errors.ts";
import { listedPriceId } from "../compute/provider-api-store.ts";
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
  /**
   * Whose file `listed` came from: the provider's own, or our copy of it when the provider has no
   * version 2 file of its own that read (catalog); null when nothing was listed.
   */
  source: PriceFileSource | null;
  /**
   * The listed prices that moved more than 2x against the ones in force, which hold the whole read
   * for an operator; empty when the read applies.
   */
  jumped: ListedPrice[];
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
      listedPriceId: null,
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
  const [book, earlier, lastChecks, catalog, files] = await Promise.all([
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
    readStoredPriceFiles(db, only, { withCopies: true }),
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
          source: null,
          jumped: [],
        };
        try {
          const body = await fetchBody(source, fetcher);
          // A whole file that's broken throws here, so its prices are only kept when the file reads.
          if (source.fromProvider) {
            result.listed = listedPrices(body);
            result.api = priceFileApi(body);
            if (result.listed) {
              result.source = "provider";
              result.jumped = jumpsFrom(result.listed, files.get(provider), now);
            }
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

  // A provider with no version 2 file of its own that read gets our copy of one instead. Its own
  // file that couldn't be read this time stays in force, as any failed read does.
  for (const { id } of catalog) {
    if (only && id !== only) continue;
    const copy = catalogListedPrices(id);
    if (!copy) continue;
    let result = results.find((each) => each.provider === id);
    if (result?.listed) continue;
    const before = files.get(id);
    if (result?.error && before?.source === "provider") continue;
    if (!result) {
      result = {
        provider: id,
        url: catalogPriceFileUrl(id),
        error: null,
        found: [],
        applied: [],
        listed: null,
        api: null,
        source: null,
        jumped: [],
      };
      results.push(result);
    }
    result.listed = copy;
    result.api = null;
    result.source = "catalog";
    result.jumped = jumpsFrom(copy, before, now);
  }

  // A provider with no price file, no page to read and no copy of ours has nothing to check.
  if (!results.length) return [];
  const stored = await Promise.all(results.map((result) => storedPrices(result, now)));
  results.forEach((result, i) => {
    result.found.push(...heldFindings(result, stored[i]!, earlier, now));
  });
  const found = results.flatMap((result) => result.found);
  const applied = results.flatMap((result) => result.applied);
  const [first, ...rest] = [
    ...results.map(({ provider, error, listed, api, source, jumped }, i) => {
      // Prices read now are in force; a read the 2x guard held waits for an operator, the prices
      // last read staying in force; a file read without prices has none; a failed read keeps
      // everything as it was.
      const pricesSource = source ?? "provider";
      const held = {
        at: now.getTime(),
        ids: stored[i]!.map((price) => price.id),
        api,
        source: pricesSource,
      };
      const read =
        listed !== null
          ? jumped.length
            ? { held }
            : { pricesReadAt: now, pricesSource, api, held: null }
          : error === null
            ? { pricesReadAt: null, pricesSource: null, api: null, held: null }
            : {};
      return db
        .insert(schema.priceCheck)
        .values({ provider, checkedAt: now, error, ...read })
        .onConflictDoUpdate({
          target: schema.priceCheck.provider,
          set: { checkedAt: now, error, ...read },
        });
    }),
    ...stored.flatMap((prices, i) =>
      prices.map((price) =>
        // A held read's prices are kept, but not as read, so they're not in force.
        results[i]!.jumped.length
          ? db
              .insert(schema.providerListedPrice)
              .values({ ...price, lastReadAt: null })
              .onConflictDoNothing()
          : db
              .insert(schema.providerListedPrice)
              .values(price)
              .onConflictDoUpdate({
                target: schema.providerListedPrice.id,
                set: { lastReadAt: now },
              }),
      ),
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
  if (applied.length || results.some((result) => result.listed !== null)) forgetPriceBook();
  forgetStoredPriceFiles();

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
  // Once a day, the labels jobs asked a provider for that its price file doesn't price. Not on a
  // provider's Check now, so the digest goes out once.
  const unpriced = only
    ? []
    : (
        await unpricedLabels(db, catalog, now).catch((error: unknown) => {
          log.warn("provider.unpriced_labels", "couldn't list unpriced labels", { error });
          return [];
        })
      )
        .filter(listed)
        .map(({ provider, labels }) => ({ name: providerName(provider), labels }));
  if (
    changes.length ||
    autoApplied.length ||
    failures.length ||
    recovered.length ||
    unpriced.length
  ) {
    const news = changes.length || autoApplied.length || failures.length || unpriced.length;
    await notifyOperators(env, {
      kind: "price-check",
      slack: priceCheckSlack(dashboard, changes, autoApplied, failures, recovered, unpriced),
      emails: [
        ...(news
          ? [
              {
                template: "price-check" as const,
                context: { changes, applied: autoApplied, failures, unpriced },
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

/** jumps against the prices the provider's stored file has in force now, if it has one. */
function jumpsFrom(
  listed: ListedPrice[],
  before: StoredPriceFile | undefined,
  now: Date,
): ListedPrice[] {
  return before ? jumps(listed, pricesAt(before.prices, before.readAt, now.getTime())) : [];
}

/**
 * The listed prices in a read that moved more than 2x (either way) against the price in force for
 * the same machine: a likely typo, like a missing zero, that an operator should see first.
 */
function jumps(listed: ListedPrice[], inForce: ListedPrice[]): ListedPrice[] {
  return listed.filter((price) => {
    const current = inForce.find((each) => each.key === price.key);
    if (!current || !(current.usdPerMinute > 0)) return false;
    const step = price.usdPerMinute / current.usdPerMinute;
    return step > MAX_STEP || step < 1 / MAX_STEP;
  });
}

/**
 * A finding for each price that held a read, for operators to approve in Admin › Prices. One
 * raised before, pending or dismissed, isn't raised again, so a held file alerts once.
 */
function heldFindings(
  { provider, url, listed, source, jumped }: PriceCheckResult,
  stored: { id: string; priceKey: string }[],
  earlier: Finding[],
  now: Date,
): Finding[] {
  if (!listed) return [];
  return jumped.flatMap((price) => {
    const id = stored[listed.indexOf(price)]!.id;
    if (earlier.some((row) => row.listedPriceId === id)) return [];
    return [
      {
        id: crypto.randomUUID(),
        provider,
        rate: price.key,
        usd: price.usdPerMinute,
        from: price.from ?? dayOf(now),
        source: source === "catalog" ? catalogPriceFileUrl(provider) : url,
        foundAt: now,
        dismissedAt: null,
        listedPriceId: id,
      },
    ];
  });
}

/** The price check's news as one Slack message, with the same links as its email. */
function priceCheckSlack(
  dashboard: string,
  found: Finding[],
  applied: Finding[],
  failures: PriceFailure[],
  recovered: PriceRecovery[],
  unpriced: UnpricedLabelsNews[],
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
  if (unpriced.length)
    lines.push(
      ":grey_question: Labels jobs used in the last day that the provider's price file doesn't price, so those jobs went unpriced:",
      ...unpriced.map(({ name, labels }) => `• ${esc(name)}: ${labels.map(esc).join(", ")}`),
    );
  for (const { name, id, consoleUrl } of recovered)
    lines.push(
      `:white_check_mark: *${esc(name)}* (\`${esc(id)}\`) prices read again. ${slackLink(consoleUrl, "Open its Pricing page")}`,
    );
  return lines.join("\n");
}

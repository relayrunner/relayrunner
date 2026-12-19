// Where each provider publishes its prices, and how to read them off that page. The API checks
// these once a day (apps/api/src/providers/prices/price-check.ts) and holds any change for an operator to approve.
// Parsers return what they found and throw when the page no longer looks the way they expect, so
// a redesign shows up as a failed check instead of a wrong price.
import { CATALOG, CATALOG_IDS, found, priceCell, tableRow } from "@relayrunner/provider-catalog";
import { GITHUB_LARGER } from "./prices.ts";

/** A price read off a provider's page: USD a minute per vCPU or per runner, as RATES says. */
export interface FoundPrice {
  rate: string;
  usd: number;
  /** The day it takes effect, when the source says (YYYY-MM-DD). */
  from?: string;
}

export interface PriceSource {
  provider: string;
  /** What the check fetches. */
  url: string;
  /** Where a person reads the same prices, for links. */
  page: string;
  parse(body: string): FoundPrice[];
  /**
   * The provider publishes this file for RelayRunner (price-file.ts), so the check applies its
   * changes on its own within limits instead of holding every one for an operator.
   */
  fromProvider?: boolean;
}

// GitHub's. A runner cloud's is the price-page.ts in its folder of providers/catalog.
const CODE_SOURCES: PriceSource[] = [
  {
    provider: "github",
    url: "https://docs.github.com/api/article/body?pathname=/en/billing/reference/actions-runner-pricing",
    page: "https://docs.github.com/en/billing/reference/actions-runner-pricing",
    // The runner tables, by billing SKU. The standard runners must all be there; a larger runner
    // is read when its row is.
    parse(md) {
      const sku = (rate: string, name: string) =>
        found(rate, priceCell(tableRow(md, (cell) => cell === `\`${name}\``)));
      const larger = GITHUB_LARGER.filter((runner) => md.includes(`\`${runner.sku}\``)).map(
        (runner) => sku(runner.rate, runner.sku),
      );
      return [
        sku("linux-1-core", "actions_linux_slim"),
        sku("linux-2-core", "actions_linux"),
        sku("linux-arm-2-core", "actions_linux_arm"),
        sku("windows-2-core", "actions_windows"),
        sku("windows-arm-2-core", "actions_windows_arm"),
        sku("macos", "actions_macos"),
        ...larger,
      ];
    },
  },
];

export const PRICE_SOURCES: PriceSource[] = [
  ...CATALOG_IDS.flatMap((provider) => {
    const page = CATALOG[provider].pricePage;
    return page ? [{ provider, ...page }] : [];
  }),
  ...CODE_SOURCES,
];

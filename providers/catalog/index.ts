// The providers whose facts live in their own folder here, as manifests (provider.json,
// runners.json, prices.json, plans.json) and, only where a label or a pricing page needs reading,
// a little code (labels.ts, price-page.ts). @relayrunner/providers builds what the apps read from
// this list. To add a provider, add its folder and list it below; catalog.test.ts checks both.
import type {
  PlansManifest,
  PricesManifest,
  ProviderManifest,
  RunnersManifest,
} from "./schema/schema.ts";
import type { Labels, PricePage } from "./types.ts";

import blacksmith from "./blacksmith/provider.json" with { type: "json" };
import blacksmithRunners from "./blacksmith/runners.json" with { type: "json" };
import blacksmithPrices from "./blacksmith/prices.json" with { type: "json" };
import blacksmithPlans from "./blacksmith/plans.json" with { type: "json" };
import blacksmithLabels from "./blacksmith/labels.ts";
import blacksmithPricePage from "./blacksmith/price-page.ts";

import groundbox from "./groundbox/provider.json" with { type: "json" };
import groundboxRunners from "./groundbox/runners.json" with { type: "json" };
import groundboxPrices from "./groundbox/prices.json" with { type: "json" };
import groundboxPlans from "./groundbox/plans.json" with { type: "json" };
import groundboxLabels from "./groundbox/labels.ts";

export interface CatalogProvider {
  provider: ProviderManifest;
  runners: RunnersManifest;
  prices: PricesManifest;
  plans?: PlansManifest;
  labels: Labels;
  pricePage?: PricePage;
}

/** The providers in the catalog, by id. */
export const CATALOG_IDS = ["blacksmith", "groundbox"] as const;
export type CatalogId = (typeof CATALOG_IDS)[number];

export const CATALOG: Record<CatalogId, CatalogProvider> = {
  blacksmith: {
    provider: blacksmith as ProviderManifest,
    runners: blacksmithRunners as RunnersManifest,
    prices: blacksmithPrices as PricesManifest,
    plans: blacksmithPlans as PlansManifest,
    labels: blacksmithLabels,
    pricePage: blacksmithPricePage,
  },
  groundbox: {
    provider: groundbox as ProviderManifest,
    runners: groundboxRunners as RunnersManifest,
    prices: groundboxPrices as PricesManifest,
    plans: groundboxPlans as PlansManifest,
    labels: groundboxLabels,
  },
};

export const isCatalogId = (id: string): id is CatalogId =>
  (CATALOG_IDS as readonly string[]).includes(id);

export type {
  PlansManifest,
  PricesManifest,
  ProviderManifest,
  RunnersManifest,
} from "./schema/schema.ts";
export type { FoundPrice, LabelRate, Labels, PricePage, RunnerSize } from "./types.ts";
export { dollars, found } from "./types.ts";

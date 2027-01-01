// Written by generate.ts from the folders here and order.json: don't edit it by hand.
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

import depot from "./depot/provider.json" with { type: "json" };
import depotRunners from "./depot/runners.json" with { type: "json" };
import depotPrices from "./depot/prices.json" with { type: "json" };
import depotPlans from "./depot/plans.json" with { type: "json" };
import depotLabels from "./depot/labels.ts";
import depotPricePage from "./depot/price-page.ts";

import namespace from "./namespace/provider.json" with { type: "json" };
import namespaceRunners from "./namespace/runners.json" with { type: "json" };
import namespacePrices from "./namespace/prices.json" with { type: "json" };
import namespacePlans from "./namespace/plans.json" with { type: "json" };
import namespaceLabels from "./namespace/labels.ts";

import warpbuild from "./warpbuild/provider.json" with { type: "json" };
import warpbuildRunners from "./warpbuild/runners.json" with { type: "json" };
import warpbuildPrices from "./warpbuild/prices.json" with { type: "json" };
import warpbuildPlans from "./warpbuild/plans.json" with { type: "json" };
import warpbuildLabels from "./warpbuild/labels.ts";
import warpbuildPricePage from "./warpbuild/price-page.ts";

import ubicloud from "./ubicloud/provider.json" with { type: "json" };
import ubicloudRunners from "./ubicloud/runners.json" with { type: "json" };
import ubicloudPrices from "./ubicloud/prices.json" with { type: "json" };
import ubicloudPlans from "./ubicloud/plans.json" with { type: "json" };
import ubicloudLabels from "./ubicloud/labels.ts";
import ubicloudPricePage from "./ubicloud/price-page.ts";

import boat from "./boat/provider.json" with { type: "json" };
import boatRunners from "./boat/runners.json" with { type: "json" };
import boatPrices from "./boat/prices.json" with { type: "json" };
import boatPlans from "./boat/plans.json" with { type: "json" };
import boatLabels from "./boat/labels.ts";
import boatPricePage from "./boat/price-page.ts";

import runsOn from "./runs-on/provider.json" with { type: "json" };
import runsOnRunners from "./runs-on/runners.json" with { type: "json" };
import runsOnLabels from "./runs-on/labels.ts";

import starsling from "./starsling/provider.json" with { type: "json" };
import starslingRunners from "./starsling/runners.json" with { type: "json" };
import starslingPrices from "./starsling/prices.json" with { type: "json" };
import starslingPlans from "./starsling/plans.json" with { type: "json" };
import starslingLabels from "./starsling/labels.ts";

import monkci from "./monkci/provider.json" with { type: "json" };
import monkciRunners from "./monkci/runners.json" with { type: "json" };
import monkciPrices from "./monkci/prices.json" with { type: "json" };
import monkciPlans from "./monkci/plans.json" with { type: "json" };
import monkciLabels from "./monkci/labels.ts";

import runloft from "./runloft/provider.json" with { type: "json" };
import runloftRunners from "./runloft/runners.json" with { type: "json" };
import runloftPrices from "./runloft/prices.json" with { type: "json" };
import runloftPlans from "./runloft/plans.json" with { type: "json" };
import runloftLabels from "./runloft/labels.ts";

import latchkey from "./latchkey/provider.json" with { type: "json" };
import latchkeyRunners from "./latchkey/runners.json" with { type: "json" };
import latchkeyPrices from "./latchkey/prices.json" with { type: "json" };
import latchkeyPlans from "./latchkey/plans.json" with { type: "json" };
import latchkeyLabels from "./latchkey/labels.ts";

import berrybox from "./berrybox/provider.json" with { type: "json" };
import berryboxRunners from "./berrybox/runners.json" with { type: "json" };
import berryboxPrices from "./berrybox/prices.json" with { type: "json" };
import berryboxPlans from "./berrybox/plans.json" with { type: "json" };
import berryboxLabels from "./berrybox/labels.ts";

import celesto from "./celesto/provider.json" with { type: "json" };
import celestoRunners from "./celesto/runners.json" with { type: "json" };
import celestoPrices from "./celesto/prices.json" with { type: "json" };
import celestoPlans from "./celesto/plans.json" with { type: "json" };
import celestoLabels from "./celesto/labels.ts";

import instabox from "./instabox/provider.json" with { type: "json" };
import instaboxRunners from "./instabox/runners.json" with { type: "json" };
import instaboxPrices from "./instabox/prices.json" with { type: "json" };
import instaboxPlans from "./instabox/plans.json" with { type: "json" };
import instaboxLabels from "./instabox/labels.ts";

import lizard from "./lizard/provider.json" with { type: "json" };
import lizardRunners from "./lizard/runners.json" with { type: "json" };
import lizardPrices from "./lizard/prices.json" with { type: "json" };
import lizardPlans from "./lizard/plans.json" with { type: "json" };
import lizardLabels from "./lizard/labels.ts";

import groundbox from "./groundbox/provider.json" with { type: "json" };
import groundboxRunners from "./groundbox/runners.json" with { type: "json" };
import groundboxPrices from "./groundbox/prices.json" with { type: "json" };
import groundboxPlans from "./groundbox/plans.json" with { type: "json" };
import groundboxLabels from "./groundbox/labels.ts";

import checklane from "./checklane/provider.json" with { type: "json" };
import checklaneRunners from "./checklane/runners.json" with { type: "json" };
import checklanePrices from "./checklane/prices.json" with { type: "json" };
import checklanePlans from "./checklane/plans.json" with { type: "json" };
import checklaneLabels from "./checklane/labels.ts";

import avrea from "./avrea/provider.json" with { type: "json" };
import avreaRunners from "./avrea/runners.json" with { type: "json" };
import avreaPrices from "./avrea/prices.json" with { type: "json" };
import avreaPlans from "./avrea/plans.json" with { type: "json" };
import avreaLabels from "./avrea/labels.ts";

import luxor from "./luxor/provider.json" with { type: "json" };
import luxorRunners from "./luxor/runners.json" with { type: "json" };
import luxorPrices from "./luxor/prices.json" with { type: "json" };
import luxorPlans from "./luxor/plans.json" with { type: "json" };
import luxorLabels from "./luxor/labels.ts";

import flamewill from "./flamewill/provider.json" with { type: "json" };
import flamewillRunners from "./flamewill/runners.json" with { type: "json" };
import flamewillPrices from "./flamewill/prices.json" with { type: "json" };
import flamewillPlans from "./flamewill/plans.json" with { type: "json" };
import flamewillLabels from "./flamewill/labels.ts";

import homemade from "./homemade/provider.json" with { type: "json" };
import homemadeRunners from "./homemade/runners.json" with { type: "json" };
import homemadePrices from "./homemade/prices.json" with { type: "json" };
import homemadePlans from "./homemade/plans.json" with { type: "json" };
import homemadeLabels from "./homemade/labels.ts";

import jog from "./jog/provider.json" with { type: "json" };
import jogRunners from "./jog/runners.json" with { type: "json" };
import jogPrices from "./jog/prices.json" with { type: "json" };
import jogPlans from "./jog/plans.json" with { type: "json" };
import jogLabels from "./jog/labels.ts";

import heaven from "./heaven/provider.json" with { type: "json" };
import heavenRunners from "./heaven/runners.json" with { type: "json" };
import heavenPrices from "./heaven/prices.json" with { type: "json" };
import heavenPlans from "./heaven/plans.json" with { type: "json" };
import heavenLabels from "./heaven/labels.ts";

import tuist from "./tuist/provider.json" with { type: "json" };
import tuistRunners from "./tuist/runners.json" with { type: "json" };
import tuistPrices from "./tuist/prices.json" with { type: "json" };
import tuistPlans from "./tuist/plans.json" with { type: "json" };
import tuistLabels from "./tuist/labels.ts";

import beam from "./beam/provider.json" with { type: "json" };
import beamRunners from "./beam/runners.json" with { type: "json" };
import beamPrices from "./beam/prices.json" with { type: "json" };
import beamPlans from "./beam/plans.json" with { type: "json" };
import beamLabels from "./beam/labels.ts";

import bead from "./bead/provider.json" with { type: "json" };
import beadRunners from "./bead/runners.json" with { type: "json" };
import beadPrices from "./bead/prices.json" with { type: "json" };
import beadPlans from "./bead/plans.json" with { type: "json" };
import beadLabels from "./bead/labels.ts";

import quietrobot from "./quietrobot/provider.json" with { type: "json" };
import quietrobotRunners from "./quietrobot/runners.json" with { type: "json" };
import quietrobotPrices from "./quietrobot/prices.json" with { type: "json" };
import quietrobotPlans from "./quietrobot/plans.json" with { type: "json" };
import quietrobotLabels from "./quietrobot/labels.ts";

import zipline from "./zipline/provider.json" with { type: "json" };
import ziplineRunners from "./zipline/runners.json" with { type: "json" };
import ziplinePrices from "./zipline/prices.json" with { type: "json" };
import ziplinePlans from "./zipline/plans.json" with { type: "json" };
import ziplineLabels from "./zipline/labels.ts";
import ziplinePricePage from "./zipline/price-page.ts";

import house from "./house/provider.json" with { type: "json" };
import houseRunners from "./house/runners.json" with { type: "json" };
import housePrices from "./house/prices.json" with { type: "json" };
import housePlans from "./house/plans.json" with { type: "json" };
import houseLabels from "./house/labels.ts";

import githubPrices from "./github/prices.json" with { type: "json" };

import pcplacePrices from "./pcplace/prices.json" with { type: "json" };

export interface CatalogProvider {
  provider: ProviderManifest;
  runners: RunnersManifest;
  /** Left out for a provider with no list prices, such as one that runs in your own cloud. */
  prices?: PricesManifest;
  plans?: PlansManifest;
  labels: Labels;
  pricePage?: PricePage;
}

/** The providers in the catalog, by id, in the order lists show them (order.json). */
export const CATALOG_IDS = [
  "blacksmith",
  "depot",
  "namespace",
  "warpbuild",
  "ubicloud",
  "boat",
  "runs-on",
  "starsling",
  "monkci",
  "runloft",
  "latchkey",
  "berrybox",
  "celesto",
  "instabox",
  "lizard",
  "groundbox",
  "checklane",
  "avrea",
  "luxor",
  "flamewill",
  "homemade",
  "jog",
  "heaven",
  "tuist",
  "beam",
  "bead",
  "quietrobot",
  "zipline",
  "house",
] as const;
export type CatalogId = (typeof CATALOG_IDS)[number];

/** The providers whose provider.json has `billing`: a workspace can connect a read-only token. */
export const BILLING_IDS = [
  "blacksmith",
  "depot",
  "namespace",
  "warpbuild",
  "ubicloud",
  "boat",
  "runloft",
  "groundbox",
  "avrea",
  "jog",
  "beam",
  "bead",
  "quietrobot",
] as const satisfies readonly CatalogId[];
export type BillingId = (typeof BILLING_IDS)[number];

/**
 * The folders with an adapter.ts: RelayRunner can start compute there on its own account, paid
 * from a workspace's balance. Just the ids, for code that can't bring in the adapters themselves.
 */
export const ADAPTER_IDS: readonly string[] = ["boat", "groundbox", "mock", "pcplace", "ubicloud"];

export const CATALOG: Record<CatalogId, CatalogProvider> = {
  blacksmith: {
    provider: blacksmith as ProviderManifest,
    runners: blacksmithRunners as RunnersManifest,
    prices: blacksmithPrices as PricesManifest,
    plans: blacksmithPlans as PlansManifest,
    labels: blacksmithLabels,
    pricePage: blacksmithPricePage,
  },
  depot: {
    provider: depot as ProviderManifest,
    runners: depotRunners as RunnersManifest,
    prices: depotPrices as PricesManifest,
    plans: depotPlans as PlansManifest,
    labels: depotLabels,
    pricePage: depotPricePage,
  },
  namespace: {
    provider: namespace as ProviderManifest,
    runners: namespaceRunners as RunnersManifest,
    prices: namespacePrices as PricesManifest,
    plans: namespacePlans as PlansManifest,
    labels: namespaceLabels,
  },
  warpbuild: {
    provider: warpbuild as ProviderManifest,
    runners: warpbuildRunners as RunnersManifest,
    prices: warpbuildPrices as PricesManifest,
    plans: warpbuildPlans as PlansManifest,
    labels: warpbuildLabels,
    pricePage: warpbuildPricePage,
  },
  ubicloud: {
    provider: ubicloud as ProviderManifest,
    runners: ubicloudRunners as RunnersManifest,
    prices: ubicloudPrices as PricesManifest,
    plans: ubicloudPlans as PlansManifest,
    labels: ubicloudLabels,
    pricePage: ubicloudPricePage,
  },
  boat: {
    provider: boat as ProviderManifest,
    runners: boatRunners as RunnersManifest,
    prices: boatPrices as PricesManifest,
    plans: boatPlans as PlansManifest,
    labels: boatLabels,
    pricePage: boatPricePage,
  },
  "runs-on": {
    provider: runsOn as ProviderManifest,
    runners: runsOnRunners as RunnersManifest,
    labels: runsOnLabels,
  },
  starsling: {
    provider: starsling as ProviderManifest,
    runners: starslingRunners as RunnersManifest,
    prices: starslingPrices as PricesManifest,
    plans: starslingPlans as PlansManifest,
    labels: starslingLabels,
  },
  monkci: {
    provider: monkci as ProviderManifest,
    runners: monkciRunners as RunnersManifest,
    prices: monkciPrices as PricesManifest,
    plans: monkciPlans as PlansManifest,
    labels: monkciLabels,
  },
  runloft: {
    provider: runloft as ProviderManifest,
    runners: runloftRunners as RunnersManifest,
    prices: runloftPrices as PricesManifest,
    plans: runloftPlans as PlansManifest,
    labels: runloftLabels,
  },
  latchkey: {
    provider: latchkey as ProviderManifest,
    runners: latchkeyRunners as RunnersManifest,
    prices: latchkeyPrices as PricesManifest,
    plans: latchkeyPlans as PlansManifest,
    labels: latchkeyLabels,
  },
  berrybox: {
    provider: berrybox as ProviderManifest,
    runners: berryboxRunners as RunnersManifest,
    prices: berryboxPrices as PricesManifest,
    plans: berryboxPlans as PlansManifest,
    labels: berryboxLabels,
  },
  celesto: {
    provider: celesto as ProviderManifest,
    runners: celestoRunners as RunnersManifest,
    prices: celestoPrices as PricesManifest,
    plans: celestoPlans as PlansManifest,
    labels: celestoLabels,
  },
  instabox: {
    provider: instabox as ProviderManifest,
    runners: instaboxRunners as RunnersManifest,
    prices: instaboxPrices as PricesManifest,
    plans: instaboxPlans as PlansManifest,
    labels: instaboxLabels,
  },
  lizard: {
    provider: lizard as ProviderManifest,
    runners: lizardRunners as RunnersManifest,
    prices: lizardPrices as PricesManifest,
    plans: lizardPlans as PlansManifest,
    labels: lizardLabels,
  },
  groundbox: {
    provider: groundbox as ProviderManifest,
    runners: groundboxRunners as RunnersManifest,
    prices: groundboxPrices as PricesManifest,
    plans: groundboxPlans as PlansManifest,
    labels: groundboxLabels,
  },
  checklane: {
    provider: checklane as ProviderManifest,
    runners: checklaneRunners as RunnersManifest,
    prices: checklanePrices as PricesManifest,
    plans: checklanePlans as PlansManifest,
    labels: checklaneLabels,
  },
  avrea: {
    provider: avrea as ProviderManifest,
    runners: avreaRunners as RunnersManifest,
    prices: avreaPrices as PricesManifest,
    plans: avreaPlans as PlansManifest,
    labels: avreaLabels,
  },
  luxor: {
    provider: luxor as ProviderManifest,
    runners: luxorRunners as RunnersManifest,
    prices: luxorPrices as PricesManifest,
    plans: luxorPlans as PlansManifest,
    labels: luxorLabels,
  },
  flamewill: {
    provider: flamewill as ProviderManifest,
    runners: flamewillRunners as RunnersManifest,
    prices: flamewillPrices as PricesManifest,
    plans: flamewillPlans as PlansManifest,
    labels: flamewillLabels,
  },
  homemade: {
    provider: homemade as ProviderManifest,
    runners: homemadeRunners as RunnersManifest,
    prices: homemadePrices as PricesManifest,
    plans: homemadePlans as PlansManifest,
    labels: homemadeLabels,
  },
  jog: {
    provider: jog as ProviderManifest,
    runners: jogRunners as RunnersManifest,
    prices: jogPrices as PricesManifest,
    plans: jogPlans as PlansManifest,
    labels: jogLabels,
  },
  heaven: {
    provider: heaven as ProviderManifest,
    runners: heavenRunners as RunnersManifest,
    prices: heavenPrices as PricesManifest,
    plans: heavenPlans as PlansManifest,
    labels: heavenLabels,
  },
  tuist: {
    provider: tuist as ProviderManifest,
    runners: tuistRunners as RunnersManifest,
    prices: tuistPrices as PricesManifest,
    plans: tuistPlans as PlansManifest,
    labels: tuistLabels,
  },
  beam: {
    provider: beam as ProviderManifest,
    runners: beamRunners as RunnersManifest,
    prices: beamPrices as PricesManifest,
    plans: beamPlans as PlansManifest,
    labels: beamLabels,
  },
  bead: {
    provider: bead as ProviderManifest,
    runners: beadRunners as RunnersManifest,
    prices: beadPrices as PricesManifest,
    plans: beadPlans as PlansManifest,
    labels: beadLabels,
  },
  quietrobot: {
    provider: quietrobot as ProviderManifest,
    runners: quietrobotRunners as RunnersManifest,
    prices: quietrobotPrices as PricesManifest,
    plans: quietrobotPlans as PlansManifest,
    labels: quietrobotLabels,
  },
  zipline: {
    provider: zipline as ProviderManifest,
    runners: ziplineRunners as RunnersManifest,
    prices: ziplinePrices as PricesManifest,
    plans: ziplinePlans as PlansManifest,
    labels: ziplineLabels,
    pricePage: ziplinePricePage,
  },
  house: {
    provider: house as ProviderManifest,
    runners: houseRunners as RunnersManifest,
    prices: housePrices as PricesManifest,
    plans: housePlans as PlansManifest,
    labels: houseLabels,
  },
};

export const isCatalogId = (id: string): id is CatalogId =>
  (CATALOG_IDS as readonly string[]).includes(id);

/** The prices.json of folders that aren't runner clouds, such as GitHub's, by id. */
const PRICE_ONLY: Record<string, PricesManifest> = {
  github: githubPrices as PricesManifest,
  pcplace: pcplacePrices as PricesManifest,
};

/**
 * Our copy of a provider's prices (its folder's prices.json): a runner cloud's, or one that keeps
 * only its prices here, such as GitHub. Undefined when it has none.
 */
export const ourCopy = (provider: string): PricesManifest | undefined =>
  isCatalogId(provider)
    ? CATALOG[provider].prices
    : Object.hasOwn(PRICE_ONLY, provider)
      ? PRICE_ONLY[provider]
      : undefined;

export * from "./exports.ts";

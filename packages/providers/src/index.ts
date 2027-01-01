// The places a job can run that RelayRunner recognises by its runs-on labels: hosted runner
// services, GitHub's own runners, and RelayRunner's Cloudflare Container. These are the facts every
// workspace shares, so they live here in code and change by pull request. The API's label matching
// (apps/api/src/providers/catalog/cloud-providers.ts) and the dashboard's logos and colours build on this list.

import { CATALOG, CATALOG_IDS, type CatalogId, isCatalogId } from "@relayrunner/provider-catalog";
import relay from "./relay.json" with { type: "json" };

import { PROVIDER_IDS, type ProviderId } from "./ids.ts";

export { PROVIDER_IDS, type ProviderId };

export interface ProviderInfo {
  name: string;
  /** One line on what it is, shown under its name. */
  summary: string;
  /** How its labels look, e.g. `depot-*`. */
  labels: string;
  /** A runs-on value that asks for one of its runners. */
  example?: string;
  /** What to do before a job can run there, shown until it has been used. */
  setup?: string;
  /** Its own dashboard, where its runners and billing live. */
  dashboardUrl?: string;
  docsUrl?: string;
  /**
   * Starts Hidden: recognised by its labels but not offered on the Providers page until an
   * operator makes it Live in Admin › Providers. Set it when adding a provider.
   */
  hidden?: boolean;
  /** Listed first on the Providers page, with the names people know, until an operator changes it. */
  featured?: boolean;
  /** Where actions/cache goes on its runners, in a few words, and its docs page that says so. */
  cache?: { text: string; url: string };
}

// The places a job runs that aren't a runner cloud in providers/catalog. The rest come from
// their provider.json.
const CODE_PROVIDERS: Record<Exclude<ProviderId, CatalogId>, ProviderInfo> = {
  github: {
    name: "GitHub",
    summary: "GitHub's own hosted runners, billed per minute in private repos.",
    labels: "ubuntu-*, windows-*, macos-*, or a larger runner's own name",
    example: "ubuntu-latest",
    setup: "Nothing to set up. GitHub's runners work in every repository.",
    docsUrl: "https://docs.github.com/en/actions/reference/runners/github-hosted-runners",
    cache: {
      text: "GitHub's servers",
      url: "https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching",
    },
  },
  cloudflare: {
    name: "Cloudflare",
    summary: "RelayRunner's own runner, a Cloudflare Container started for each job.",
    labels: "relayrunner-container",
    example: "relayrunner-container",
    setup:
      "Container runners are in early access. Email feedback@relayrunner.dev to turn them on for your organization.",
  },
  // A sandbox provider (sandbox.ts): RelayRunner starts each job's runner in the workspace's own
  // Modal account, with the token it connected. Hidden until it's released (`provider-modal`).
  modal: {
    name: "Modal",
    summary:
      "Sandboxes in your own Modal account. RelayRunner starts one per job with its runner, and Modal bills you.",
    labels: "relayrunner-modal-*",
    dashboardUrl: "https://modal.com/apps",
    docsUrl: "https://modal.com/docs/guide/sandboxes",
    hidden: true,
  },
  // A Provider API provider (apps/api/src/providers/compute/provider-api.ts) for testing the API
  // end to end. Hidden until it's released (`provider-api`).
  mock: {
    name: "Mock provider",
    summary:
      "A test runner cloud that implements RelayRunner's Provider API, with a Cloudflare Container per job.",
    labels: "relayrunner-mock-*",
    hidden: true,
  },
  // Leased on RelayRunner's own account through providers/catalog/pcplace/adapter.ts. Hidden until
  // real jobs have run there.
  pcplace: {
    name: "PC Place",
    summary:
      "Linux x64 virtual machines with Docker, one started for each job and billed by the second.",
    labels: "relayrunner-pcplace-*",
    dashboardUrl: "https://app.pc.place",
    docsUrl: "https://pc.place/docs/api",
    hidden: true,
  },
  other: {
    name: "Other",
    summary: "Labels RelayRunner doesn't recognise yet: another service, or a custom runner.",
    labels: "anything else",
  },
};

// A provider.json's listing, without what the other exports carry (routing, billing).
function listing(id: CatalogId): ProviderInfo {
  const { $schema: _, id: __, routing: ___, billing: ____, ...info } = CATALOG[id].provider;
  return info;
}

export const PROVIDERS = Object.fromEntries(
  PROVIDER_IDS.map((id) => [id, isCatalogId(id) ? listing(id) : CODE_PROVIDERS[id]]),
) as Record<ProviderId, ProviderInfo>;

export const isProviderId = (value: string): value is ProviderId =>
  (PROVIDER_IDS as readonly string[]).includes(value);

/**
 * The hosted runner services a relay can send a job to. Each runs a job under the customer's own
 * account through its own GitHub App, which picks up any job queued with one of its labels, so
 * routing to one only means answering one of its labels. Each is a step in the runner order and an
 * input on the relay, both named by its id. They're the runner clouds in providers/catalog.
 */
export const HOSTED_PROVIDER_IDS = CATALOG_IDS;

export type HostedProviderId = (typeof HOSTED_PROVIDER_IDS)[number];

// How each service's labels start, e.g. `depot-ubuntu-24.04-8`. A prefix ending in `-` also matches
// the bare name (`ubicloud`). RunsOn's carry the run id, `runs-on=<run id>/runner=...`. Boat's take
// options after a `/`, as in `boat-large/debug`. They come from each provider.json. relay.json
// repeats these for the CLI, which reads that file; relay.test.ts keeps the two equal.
export const LABEL_PREFIXES = Object.fromEntries(
  HOSTED_PROVIDER_IDS.map((id) => [id, CATALOG[id].provider.routing.labelPrefixes]),
) as Record<HostedProviderId, string[]>;

/** The relay version `relayrunner init` writes and the skills and agent guide show. */
export const RELAY_REF = relay.relayRef;

/** Whether a lowercase label starts with one of `prefixes`, or is the bare name one ends in `-`. */
export const matchesPrefix = (prefixes: readonly string[], lower: string) =>
  prefixes.some(
    (prefix) => lower.startsWith(prefix) || (prefix.endsWith("-") && lower === prefix.slice(0, -1)),
  );

const matches = (provider: HostedProviderId, lower: string) =>
  matchesPrefix(LABEL_PREFIXES[provider], lower);

/** Whether `label` asks for one of `provider`'s runners. */
export const isProviderLabel = (provider: HostedProviderId, label: string) =>
  matches(provider, label.toLowerCase());

/** The hosted provider whose runners a label asks for, or null. */
export function hostedProviderOf(label: string): HostedProviderId | null {
  const lower = label.toLowerCase();
  return HOSTED_PROVIDER_IDS.find((id) => matches(id, lower)) ?? null;
}

// How each service's GitHub App slug reads, as listed in an org's installed apps. Matched loosely:
// RunsOn's app is one each customer creates from its stack, so its slug varies.
export const APP_SLUG_PATTERNS = Object.fromEntries(
  HOSTED_PROVIDER_IDS.map((id) => [id, new RegExp(CATALOG[id].provider.routing.appSlug)]),
) as Record<HostedProviderId, RegExp>;

// Whether a hosted provider skips a kind of repo, by its provider.json or by the code list.
const skips = (flag: "skipsPublicRepos" | "skipsPersonalAccounts"): readonly HostedProviderId[] =>
  HOSTED_PROVIDER_IDS.filter((id) => CATALOG[id].provider.routing[flag] === true);

/**
 * Hosted providers that refuse public repos' jobs, so the Router skips them for public repos
 * instead of leaving the job queued. Boat unless the GitHub account allows them and lists whoever
 * started the run, which the Router reads from the workspace's Boat connection
 * (https://docs.boat.dev/ci#public-repositories, apps/api/src/providers/limits/boat.ts); BerryBox runs private repos only
 * (https://docs.berrybox.io/docs/getting-started/availability). Jog refuses a public repo's runs
 * that someone without write access caused, such as fork pull requests, and never hands them back
 * to GitHub's runners (https://usejog.com/docs/runners/#public-repositories).
 */
export const SKIPS_PUBLIC_REPOS = skips("skipsPublicRepos");

/**
 * Hosted providers whose runners only serve GitHub organizations, so the Router skips them for a
 * personal account's repos instead of leaving the job queued.
 * https://docs.starsling.dev, https://monkci.com/docs/quickstart,
 * https://latchkey.dev/documentation/install-the-github-app,
 * https://docs.berrybox.io/docs/getting-started/availability, https://lizard.build/ci,
 * https://flamewill.com/docs/, https://docs.homemade.dev/ci-runners,
 * https://tuist.dev/en/docs/guides/features/runners/ci-providers/github-actions,
 * https://github.com/zipline-ci/support/issues/4 (Zipline says personal accounts are coming)
 */
export const SKIPS_PERSONAL_ACCOUNTS = skips("skipsPersonalAccounts");

/** The hosted providers whose GitHub App is among these installed app slugs. */
export function providersOfAppSlugs(slugs: string[]): HostedProviderId[] {
  const lower = slugs.map((slug) => slug.toLowerCase());
  return HOSTED_PROVIDER_IDS.filter((id) => lower.some((slug) => APP_SLUG_PATTERNS[id].test(slug)));
}

/** A provider's name, or the id itself when it isn't one RelayRunner knows. */
export const providerName = (id: string) => (isProviderId(id) ? PROVIDERS[id].name : id);

/**
 * Where a job ran, by its Job times environment key: `depot:<label>` and the like for providers,
 * plain `container` for the Cloudflare Container, and `machine` for `machine:<id>` and
 * `self-hosted:<group>`, the runners people host themselves. `known` says which ids are
 * providers; pass a catalog's to count the ones operators added.
 */
export function providerOfEnvironment(
  key: string,
  known: (id: string) => boolean = isProviderId,
): string {
  if (key === "container") return "cloudflare";
  if (key.startsWith("machine:") || key.startsWith("self-hosted:")) return "machine";
  const id = key.slice(0, key.indexOf(":"));
  return known(id) ? id : "other";
}

/** The runner label in an environment key: `linux-2-core` for `github:linux-2-core`. */
export const labelOfEnvironment = (key: string) => key.slice(key.indexOf(":") + 1);
export {
  AUTO_SIZE_MESSAGE,
  AUTO_SIZES,
  type AutoSize,
  DEFAULT_AUTO_SIZE,
  githubPublicVcpus,
  isAutoSize,
  labelForShape,
  labelForSize,
  SHAPE_ARCHES,
  SHAPE_OSES,
  SHAPE_PLATFORM_NAMES,
  type ShapeArch,
  type ShapeOs,
  type ShapePlatform,
  sellsPlatform,
  shapePlatform,
} from "./auto-sizes.ts";
export {
  ADDED_RATE,
  BASE_BOOK,
  BASE_PRICES,
  dayMs,
  dayOf,
  isDay,
  priceAt,
  GITHUB_LABELS,
  type GitHubRunner,
  githubLargerRate,
  githubRate,
  billedJobSeconds,
  billsBySecond,
  hasListPrices,
  isNamespaceProfile,
  isRate,
  listRate,
  withRunnerShapes,
  type NamespaceShape,
  type PriceBook,
  priceBook,
  type PricedProvider,
  type BookPrice,
  PRICES_CHECKED,
  type RatePrices,
  RATES,
  rateName,
  ratePrices,
  rateText,
  rateUnit,
  githubMatch,
  platformOf,
  runnerPlatform,
  type RunnerPlatform,
  type RunnerSize,
  runnerSize,
  sizeText,
} from "./prices.ts";
export {
  cheapestFit,
  type LeasePrice,
  leaseCostMicros,
  microsPerMinute,
  sellMicros,
} from "./lease-price.ts";
export { type CatalogRow, type CatalogRunner, runnerCatalog } from "./runner-catalog.ts";
export { type FoundPrice, PRICE_SOURCES, type PriceSource } from "./price-sources.ts";
export {
  FINAL_WITHIN_CEILING_SECONDS,
  FINAL_WITHIN_DEFAULT_SECONDS,
  parsePriceFile,
  PRICE_FILE_PATH,
  type PriceFileApi,
  priceFileApi,
  type MachinePrice,
  type ListedPrice,
  listedPrices,
  listedPrice,
  listedLabelFor,
  listedLabelRate,
  listedRatePrices,
  machinePricesOf,
  pricesAt,
  type StoredPrice,
  type StoredPriceFile,
  type PriceFileSource,
  catalogListedPrices,
  catalogPriceFileUrl,
  storedCopyBookPrices,
  withListedPrices,
  priceFileExample,
  priceFileSource,
  type MachineShape,
  shapeFits,
} from "./price-file.ts";
export {
  amountMicros,
  type BillingTerms,
  billableSeconds,
  boundSeconds,
  ceilSeconds,
  DECIMAL,
  decimalUnits,
  ROUTED_INCREMENT_SECONDS,
  ROUTED_MINIMUM_SECONDS,
  secondsDecimal,
  unitsDecimal,
} from "./lease-terms.ts";
export {
  BILLING_PROVIDER_IDS,
  BILLING_PROVIDERS,
  type BillingOption,
  type BillingProviderId,
  type BillingProviderInfo,
  billingOptionValue,
  defaultBillingOptions,
  isBillingProvider,
} from "./billing.ts";
export {
  type Allowance,
  includedAllowances,
  limitLines,
  monthlyAllowances,
  type PlanCap,
  type Platform,
  PLATFORMS,
  PLANS,
  type ProviderPlan,
  type ProviderPlans,
  providerPlans,
  RUNNER_CLOUD_IDS,
  startsAt,
  twoVcpuMinute,
} from "./plans.ts";
export {
  BALANCE_KEY,
  isApiProvider,
  isSandboxProvider,
  SANDBOX_PROVIDER_IDS,
  type SandboxProviderId,
} from "./sandbox-ids.ts";
export { type AccountState, type SetupFacts, type SetupParts, setupParts } from "./setup.ts";

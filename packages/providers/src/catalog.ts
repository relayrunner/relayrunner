// The provider list the dashboard and reports use: the code list in index.ts with the rows
// operators save in D1 (the API's `provider` table) on top. A row for a provider in code replaces
// its text and links; a row with a new id adds a provider, recognised by its label prefixes, with
// no deploy. Routing and per-size prices stay in code, so an added provider has neither until a
// pull request gives it them. The docs site reads the code list alone.
import {
  isProviderId,
  LABEL_PREFIXES,
  matchesPrefix,
  PROVIDER_IDS,
  PROVIDERS,
  type ProviderInfo,
} from "./index.ts";
import { ADAPTER_IDS } from "@relayrunner/provider-catalog";
import { isApiProvider, isSandboxProvider } from "./sandbox-ids.ts";

/**
 * Whether users are offered a provider. Live: listed on the Providers page. Hidden: recognised
 * when a job runs on its labels, and kept working for workspaces that use it, but not offered.
 * Off: not recognised at all, so its jobs count as Other; only for providers operators add.
 */
export const PROVIDER_STATUSES = ["live", "hidden", "off"] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];

/** Providers whose status can't change: GitHub is the fallback and Other catches the rest. */
export const FIXED_STATUS = new Set(["github", "other"]);

/** Whether the provider keeps anything from the jobs it runs once they finish. */
export const ZERO_DATA_RETENTION = ["yes", "no"] as const;
export type ZeroDataRetention = (typeof ZERO_DATA_RETENTION)[number];

/** How far along the provider's SOC 2 report is. */
export const SOC2_STATUSES = ["type_2", "type_1", "in_progress", "none"] as const;
export type Soc2Status = (typeof SOC2_STATUSES)[number];

/** Where the provider runs jobs and keeps their data. Other comes with the provider's own words. */
export const PROVIDER_REGIONS = ["us", "eu", "other"] as const;
export type ProviderRegion = (typeof PROVIDER_REGIONS)[number];

/**
 * How much RelayRunner vouches for a provider, as an operator sets it. Verified: an established
 * company we've checked. Community: listed, but run by a small team or one person. Null until an
 * operator decides, and then nothing is shown.
 */
export const PROVIDER_TRUST = ["verified", "community"] as const;
export type ProviderTrust = (typeof PROVIDER_TRUST)[number];

/**
 * The ways someone can use a provider. Subscription: their own plan there, through the provider's
 * GitHub App and its runner labels. Key: their own account, through RelayRunner's adapter with a key
 * they connect. Balance: RelayRunner's account there, paid from the workspace's balance.
 */
export const PROVIDER_WAYS = ["subscription", "key", "balance"] as const;
export type ProviderWay = (typeof PROVIDER_WAYS)[number];

/** Whether each way is on, for the ways code has built for a provider. A way left out isn't built. */
export type ProviderWays = Partial<Record<ProviderWay, boolean>>;

/**
 * The ways built for a provider and whether each starts on. Subscription: it has label prefixes.
 * Key: a sandbox provider the workspace connects its own account to (Modal). Balance: it has an
 * adapter (ADAPTER_IDS), on once the Router sends it jobs (API_PROVIDER_IDS) and off until then, so
 * an operator turns a new adapter on when it's ready.
 */
export function builtWays(id: string, prefixes: readonly string[]): ProviderWays {
  if (FIXED_STATUS.has(id)) return {};
  const ways: ProviderWays = {};
  if (prefixes.length > 0) ways.subscription = true;
  if (isSandboxProvider(id) && !isApiProvider(id)) ways.key = true;
  if (isApiProvider(id) || ADAPTER_IDS.includes(id)) ways.balance = isApiProvider(id);
  return ways;
}

/** The built ways with an operator's switches on top. A switch for a way that isn't built does nothing. */
export function resolveWays(built: ProviderWays, overrides: ProviderWays): ProviderWays {
  const ways: ProviderWays = {};
  for (const way of PROVIDER_WAYS)
    if (built[way] !== undefined) ways[way] = overrides[way] ?? built[way];
  return ways;
}

/** Whether a provider's jobs may go through this way: built and not turned off. */
export const wayOn = (provider: Pick<CatalogProvider, "ways"> | undefined, way: ProviderWay) =>
  provider?.ways[way] === true;

/** A year and month, as YYYY-MM. */
export const YEAR_MONTH = /^(19|20)\d\d-(0[1-9]|1[0-2])$/;

/** What a provider says about its policies and audits. Null where it hasn't said. */
export interface ProviderCompliance {
  dataPolicyUrl: string | null;
  privacyPolicyUrl: string | null;
  termsUrl: string | null;
  zeroDataRetention: ZeroDataRetention | null;
  soc2: Soc2Status | null;
  region: ProviderRegion | null;
  /** The region in the provider's words, when it's Other. */
  regionOther: string | null;
  /** Written by hand, one per line. */
  subprocessors: string | null;
  /** The month the provider started operating, as YYYY-MM. */
  operatingSince: string | null;
}

export const NO_COMPLIANCE: ProviderCompliance = {
  dataPolicyUrl: null,
  privacyPolicyUrl: null,
  termsUrl: null,
  zeroDataRetention: null,
  soc2: null,
  region: null,
  regionOther: null,
  subprocessors: null,
  operatingSince: null,
};

export interface CatalogProvider extends ProviderInfo {
  id: string;
  /** Label prefixes that pick out its runners. Empty for ones code matches another way. */
  prefixes: string[];
  /** An https image URL for its mark. Only added providers use it; ones in code have their own. */
  logoUrl?: string;
  /** The price file the provider publishes, which the daily price check reads. */
  priceUrl?: string;
  /** Its policies and audits, as its owners or operators set them. Left out before anyone has. */
  compliance?: ProviderCompliance;
  /** In the code list. An operator can change its text but not remove it. */
  builtIn: boolean;
  status: ProviderStatus;
  /** Listed first on the Providers page, with the names people know. */
  featured: boolean;
  /** Verified or Community, as an operator set it; null when none has. */
  trust: ProviderTrust | null;
  /** The ways built for it and whether each is on, with operators' switches applied. */
  ways: ProviderWays;
  /** The switches operators set, over the code's choice. Empty when none has. */
  wayOverrides: ProviderWays;
  /** Who last saved it in the admin, or null when it's as in code. */
  updatedBy: string | null;
  updatedAt: string | null;
}

/** A provider an operator saved, as the API stores it. */
export interface ProviderRow {
  id: string;
  name: string;
  summary: string;
  labels: string;
  /** Ignored for providers in code, whose labels are matched in code. */
  prefixes: string[];
  example: string | null;
  setup: string | null;
  dashboardUrl: string | null;
  docsUrl: string | null;
  logoUrl: string | null;
  priceUrl: string | null;
  status: ProviderStatus;
  /** Null keeps the code's choice. */
  featured: boolean | null;
  dataPolicyUrl?: string | null;
  privacyPolicyUrl?: string | null;
  termsUrl?: string | null;
  zeroDataRetention?: ZeroDataRetention | null;
  soc2?: Soc2Status | null;
  region?: ProviderRegion | null;
  regionOther?: string | null;
  subprocessors?: string | null;
  operatingSince?: string | null;
  trust?: ProviderTrust | null;
  /** An operator's switch for each way; null keeps the code's choice. */
  waySubscription?: boolean | null;
  wayKey?: boolean | null;
  wayBalance?: boolean | null;
  updatedBy: string;
  updatedAt: string;
}

const prefixesOf = (id: string): string[] =>
  Object.hasOwn(LABEL_PREFIXES, id) ? LABEL_PREFIXES[id as keyof typeof LABEL_PREFIXES] : [];

const fromCode = (id: (typeof PROVIDER_IDS)[number]): CatalogProvider => ({
  id,
  ...PROVIDERS[id],
  prefixes: prefixesOf(id),
  builtIn: true,
  status: PROVIDERS[id].hidden ? "hidden" : "live",
  featured: PROVIDERS[id].featured ?? false,
  trust: null,
  ways: builtWays(id, prefixesOf(id)),
  wayOverrides: {},
  updatedBy: null,
  updatedAt: null,
});

export const BASE_CATALOG: CatalogProvider[] = PROVIDER_IDS.map(fromCode);

const optional = (value: string | null) => value || undefined;

/** A row's way switches, leaving out the ones it doesn't set. */
function overridesOf(row: ProviderRow): ProviderWays {
  const overrides: ProviderWays = {};
  if (typeof row.waySubscription === "boolean") overrides.subscription = row.waySubscription;
  if (typeof row.wayKey === "boolean") overrides.key = row.wayKey;
  if (typeof row.wayBalance === "boolean") overrides.balance = row.wayBalance;
  return overrides;
}

/**
 * Every provider: the code list in its order with operators' rows on top, then the ones operators
 * added by name, then Other.
 */
export function providerCatalog(rows: ProviderRow[]): CatalogProvider[] {
  const saved = new Map(rows.map((row) => [row.id, row]));
  const entry = (row: ProviderRow, base?: CatalogProvider): CatalogProvider => {
    const prefixes = base ? base.prefixes : row.prefixes;
    const wayOverrides = overridesOf(row);
    return {
      id: row.id,
      name: row.name,
      summary: row.summary,
      labels: row.labels,
      example: optional(row.example),
      setup: optional(row.setup),
      dashboardUrl: optional(row.dashboardUrl),
      docsUrl: optional(row.docsUrl),
      logoUrl: base ? undefined : optional(row.logoUrl),
      priceUrl: optional(row.priceUrl),
      compliance: {
        dataPolicyUrl: row.dataPolicyUrl ?? null,
        privacyPolicyUrl: row.privacyPolicyUrl ?? null,
        termsUrl: row.termsUrl ?? null,
        zeroDataRetention: row.zeroDataRetention ?? null,
        soc2: row.soc2 ?? null,
        region: row.region ?? null,
        regionOther: row.regionOther ?? null,
        subprocessors: row.subprocessors ?? null,
        operatingSince: row.operatingSince ?? null,
      },
      // Kept from code: operators don't edit it.
      cache: base?.cache,
      prefixes,
      builtIn: Boolean(base),
      // Off only applies to added providers: code matches its own providers' labels elsewhere too.
      status: FIXED_STATUS.has(row.id)
        ? "live"
        : base && row.status === "off"
          ? "hidden"
          : row.status,
      featured: row.featured ?? base?.featured ?? false,
      trust: row.trust ?? null,
      ways: resolveWays(builtWays(row.id, prefixes), wayOverrides),
      wayOverrides,
      updatedBy: row.updatedBy,
      updatedAt: row.updatedAt,
    };
  };
  const merged = (base: CatalogProvider) => {
    const row = saved.get(base.id);
    return row ? entry(row, base) : base;
  };
  const added = rows
    .filter((row) => !isProviderId(row.id))
    .map((row) => entry(row))
    .sort((a, b) => a.name.localeCompare(b.name));
  // Other is last in the code list, and stays last.
  const base = BASE_CATALOG.map(merged);
  return [...base.slice(0, -1), ...added, ...base.slice(-1)];
}

/**
 * The first provider in the list whose prefixes match one of the (lowercase) labels, with that
 * label. Providers in code come first, so an added one never takes their labels. Ones turned off
 * match nothing.
 */
export function catalogProviderOf(
  catalog: readonly CatalogProvider[],
  labels: readonly string[],
): { id: string; name: string; label: string } | null {
  for (const provider of catalog) {
    if (provider.status === "off") continue;
    const label = labels.find((l) => matchesPrefix(provider.prefixes, l));
    if (label) return { id: provider.id, name: provider.name, label };
  }
  return null;
}

// Ids that mean something else in environment keys and routes.
const RESERVED = new Set(["machine", "container", "self-hosted", "relayrunner", "catalog", "new"]);
// Labels that already mean a runner of GitHub's, a person's own, or RelayRunner's.
const TAKEN_STARTS = ["ubuntu", "windows", "macos", "xcode", "self-hosted", "relayrunner"];

/** Why a new provider can't take this id or these prefixes, as an API error code (@relayrunner/errors). */
export type ProviderProblem =
  | "PROVIDER_ID_INVALID"
  | "PROVIDER_EXISTS"
  | "PROVIDER_PREFIXES_INVALID"
  | "PROVIDER_PREFIX_TAKEN";

/** Why a new provider can't take this id, or null when it can. */
export function providerIdProblem(
  catalog: readonly CatalogProvider[],
  id: string,
): ProviderProblem | null {
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id) || RESERVED.has(id)) return "PROVIDER_ID_INVALID";
  return catalog.some((p) => p.id === id) ? "PROVIDER_EXISTS" : null;
}

/**
 * Why an added provider can't use these label prefixes, or null when it can. They mustn't catch
 * labels that already mean another provider or GitHub's own runners.
 */
export function prefixProblem(
  catalog: readonly CatalogProvider[],
  id: string,
  prefixes: readonly string[],
): ProviderProblem | null {
  if (prefixes.length === 0) return "PROVIDER_PREFIXES_INVALID";
  for (const prefix of prefixes) {
    if (!/^[a-z0-9][a-z0-9._=/-]{2,}$/.test(prefix)) return "PROVIDER_PREFIXES_INVALID";
    // Either one starting the other means some label would match both.
    const bare = prefix.replace(/-$/, "");
    const clash = (other: string) => {
      const theirs = other.replace(/-$/, "");
      return theirs.startsWith(bare) || bare.startsWith(theirs);
    };
    if (TAKEN_STARTS.some(clash)) return "PROVIDER_PREFIX_TAKEN";
    if (catalog.some((p) => p.id !== id && p.prefixes.some(clash))) return "PROVIDER_PREFIX_TAKEN";
  }
  return null;
}

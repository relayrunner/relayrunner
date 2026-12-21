// Writes what the catalog's folders imply, so adding a provider is adding its folder:
// - order.json: every runner cloud's folder (one whose provider.json has `routing`), in the order
//   lists show them. A new folder goes at the end; reorder it by hand.
// - index.ts: imports each runner cloud's manifests and code, in that order.
// - adapters.ts: every folder's adapter.ts, for the API alone (it calls providers' APIs, so it
//   stays out of the dashboard's and site's bundles).
// - schema/*.json: the JSON Schemas from schema/schema.ts.
// - packages/providers/src/relay.json's labelPrefixes, which the CLI reads.
// Run it with `pnpm --filter @relayrunner/provider-catalog generate`; catalog.test.ts fails while
// any of these is out of date.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { MANIFESTS } from "./schema/schema.ts";
import { z } from "zod";

const jsonSchema = (schema: z.ZodType) =>
  `${JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2)}\n`;

const here = new URL("./", import.meta.url);
const RELAY = new URL("../../packages/providers/src/relay.json", import.meta.url);

const has = (id: string, file: string) => existsSync(new URL(`${id}/${file}`, here));

/** Every provider's folder, runner clouds and adapter-only providers alike. */
export const folders = () =>
  readdirSync(here)
    .filter(
      (name) =>
        !["schema", "node_modules"].includes(name) && statSync(new URL(name, here)).isDirectory(),
    )
    .sort();

const manifest = (id: string) =>
  JSON.parse(readFileSync(new URL(`${id}/provider.json`, here), "utf8")) as {
    routing?: { labelPrefixes: string[] };
    billing?: unknown;
  };

/** The folders of providers RelayRunner routes to by label: the ones CATALOG lists. */
export const runnerClouds = () => folders().filter((id) => manifest(id).routing);

/** The folders with prices.json that aren't runner clouds, such as GitHub's: only their prices. */
export const priceOnlyFolders = () =>
  folders().filter((id) => !manifest(id).routing && has(id, "prices.json"));

/** The folders with an adapter.ts: the providers RelayRunner can start compute on. */
export const adapterFolders = () => folders().filter((id) => has(id, "adapter.ts"));

/** order.json as it should be: its ids still with a folder, then new folders by name. */
export function order(): string[] {
  const listed = JSON.parse(readFileSync(new URL("order.json", here), "utf8")) as string[];
  const all = runnerClouds();
  return [...listed.filter((id) => all.includes(id)), ...all.filter((id) => !listed.includes(id))];
}

// blacksmith, runsOn
const name = (id: string) => id.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const key = (id: string) => (/^[a-z]+$/.test(id) ? id : `"${id}"`);

/** index.ts as it should be for these ids. */
export function index(
  ids: readonly string[],
  adapterIds: readonly string[] = [],
  priceOnlyIds: readonly string[] = [],
): string {
  const imports: string[] = [];
  const entries: string[] = [];
  for (const id of ids) {
    const v = name(id);
    const json = (file: string, as: string) =>
      `import ${as} from "./${id}/${file}" with { type: "json" };`;
    imports.push(json("provider.json", v), json("runners.json", `${v}Runners`));
    const fields = [
      `    provider: ${v} as ProviderManifest,`,
      `    runners: ${v}Runners as RunnersManifest,`,
    ];
    if (has(id, "prices.json")) {
      imports.push(json("prices.json", `${v}Prices`));
      fields.push(`    prices: ${v}Prices as PricesManifest,`);
    }
    if (has(id, "plans.json")) {
      imports.push(json("plans.json", `${v}Plans`));
      fields.push(`    plans: ${v}Plans as PlansManifest,`);
    }
    imports.push(`import ${v}Labels from "./${id}/labels.ts";`);
    fields.push(`    labels: ${v}Labels,`);
    if (has(id, "price-page.ts")) {
      imports.push(`import ${v}PricePage from "./${id}/price-page.ts";`);
      fields.push(`    pricePage: ${v}PricePage,`);
    }
    imports.push("");
    entries.push(`  ${key(id)}: {\n${fields.join("\n")}\n  },`);
  }
  const priceOnly = priceOnlyIds.map((id) => {
    imports.push(`import ${name(id)}Prices from "./${id}/prices.json" with { type: "json" };`, "");
    return `  ${key(id)}: ${name(id)}Prices as PricesManifest,`;
  });
  const billing = ids.filter((id) => manifest(id).billing);
  const list = (items: readonly string[]) => items.map((id) => `  "${id}",\n`).join("");
  return `// Written by generate.ts from the folders here and order.json: don't edit it by hand.
import type {
  PlansManifest,
  PricesManifest,
  ProviderManifest,
  RunnersManifest,
} from "./schema/schema.ts";
import type { Labels, PricePage } from "./types.ts";

${imports.join("\n")}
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
${list(ids)}] as const;
export type CatalogId = (typeof CATALOG_IDS)[number];

/** The providers whose provider.json has \`billing\`: a workspace can connect a read-only token. */
export const BILLING_IDS = [
${list(billing)}] as const satisfies readonly CatalogId[];
export type BillingId = (typeof BILLING_IDS)[number];

/**
 * The folders with an adapter.ts: RelayRunner can start compute there on its own account, paid
 * from a workspace's balance. Just the ids, for code that can't bring in the adapters themselves.
 */
export const ADAPTER_IDS: readonly string[] = [${adapterIds.map((id) => `"${id}"`).join(", ")}];

export const CATALOG: Record<CatalogId, CatalogProvider> = {
${entries.join("\n")}
};

export const isCatalogId = (id: string): id is CatalogId =>
  (CATALOG_IDS as readonly string[]).includes(id);

/** The prices.json of folders that aren't runner clouds, such as GitHub's, by id. */
const PRICE_ONLY: Record<string, PricesManifest> = {
${priceOnly.join("\n")}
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
`;
}

/** relay.json as it should be: its label prefixes from each provider.json, in order. */
export function relay(ids: readonly string[]): string {
  const current = JSON.parse(readFileSync(RELAY, "utf8"));
  const labelPrefixes = Object.fromEntries(
    ids.map((id) => [id, manifest(id).routing!.labelPrefixes]),
  );
  return `${JSON.stringify({ ...current, labelPrefixes }, null, 2)}\n`;
}

/** adapters.ts as it should be for these ids. */
export function adapters(ids: readonly string[]): string {
  const imports = ids.map((id) => `import ${name(id)} from "./${id}/adapter.ts";`);
  const entries = ids.map((id) =>
    key(id) === name(id) ? `  ${id},` : `  ${key(id)}: ${name(id)},`,
  );
  return `// Written by generate.ts from the folders with an adapter.ts: don't edit it by hand.
// The API alone imports this (@relayrunner/provider-catalog/adapters): adapters call providers'
// APIs, so they stay out of the dashboard's and site's bundles.
import type { ProviderAdapter } from "@relayrunner/provider-adapter";

${imports.join("\n")}

/** Each provider's adapter, by its folder's name: how RelayRunner starts compute there. */
export const ADAPTERS = {
${entries.join("\n")}
} as const satisfies Record<string, ProviderAdapter<never>>;
export type AdapterId = keyof typeof ADAPTERS;
`;
}

/** Each file generate writes, with what it should hold. */
export function outputs(): [URL, string][] {
  const ids = order();
  return [
    [new URL("order.json", here), `${JSON.stringify(ids, null, 2)}\n`],
    [new URL("index.ts", here), index(ids, adapterFolders(), priceOnlyFolders())],
    [new URL("adapters.ts", here), adapters(adapterFolders())],
    [RELAY, relay(ids)],
    ...Object.entries(MANIFESTS).map(([file, schema]): [URL, string] => [
      new URL(`schema/${file}`, here),
      jsonSchema(schema),
    ]),
  ];
}

if (import.meta.main) {
  const files = outputs();
  for (const [url, body] of files) writeFileSync(url, body);
  // The repo's formatter lays JSON out its own way; tests compare JSON by value.
  execFileSync("pnpm", ["exec", "oxfmt", ...files.map(([url]) => url.pathname)], {
    stdio: "inherit",
  });
}

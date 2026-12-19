// Writes what the catalog's folders imply, so adding a provider is adding its folder:
// - order.json: every folder, in the order lists show providers. A new folder goes at the end;
//   reorder it by hand.
// - index.ts: imports each folder's manifests and code, in that order.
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

/** Every provider's folder. */
export const folders = () =>
  readdirSync(here)
    .filter(
      (name) =>
        !["schema", "node_modules"].includes(name) && statSync(new URL(name, here)).isDirectory(),
    )
    .sort();

/** order.json as it should be: its ids still with a folder, then new folders by name. */
export function order(): string[] {
  const listed = JSON.parse(readFileSync(new URL("order.json", here), "utf8")) as string[];
  const all = folders();
  return [...listed.filter((id) => all.includes(id)), ...all.filter((id) => !listed.includes(id))];
}

// blacksmith, runsOn
const name = (id: string) => id.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const key = (id: string) => (/^[a-z]+$/.test(id) ? id : `"${id}"`);

/** index.ts as it should be for these ids. */
export function index(ids: readonly string[]): string {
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
  const billing = ids.filter(
    (id) => JSON.parse(readFileSync(new URL(`${id}/provider.json`, here), "utf8")).billing,
  );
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

export const CATALOG: Record<CatalogId, CatalogProvider> = {
${entries.join("\n")}
};

export const isCatalogId = (id: string): id is CatalogId =>
  (CATALOG_IDS as readonly string[]).includes(id);

export * from "./exports.ts";
`;
}

/** relay.json as it should be: its label prefixes from each provider.json, in order. */
export function relay(ids: readonly string[]): string {
  const current = JSON.parse(readFileSync(RELAY, "utf8"));
  const labelPrefixes = Object.fromEntries(
    ids.map((id) => [
      id,
      JSON.parse(readFileSync(new URL(`${id}/provider.json`, here), "utf8")).routing.labelPrefixes,
    ]),
  );
  return `${JSON.stringify({ ...current, labelPrefixes }, null, 2)}\n`;
}

/** Each file generate writes, with what it should hold. */
export function outputs(): [URL, string][] {
  const ids = order();
  return [
    [new URL("order.json", here), `${JSON.stringify(ids, null, 2)}\n`],
    [new URL("index.ts", here), index(ids)],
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

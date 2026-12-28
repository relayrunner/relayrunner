/*
 * The site's API reference pages. Each renders at its path (ApiReference.astro) and also has a
 * .md and a .txt version built from the same spec (src/pages/docs/**\/*.md.ts and *.txt.ts), like
 * the docs pages do (src/lib/agent-docs.ts).
 */
import providerSpec from "@relayrunner/provider-api/provider-api-v1.openapi.json";
import priceFileSchema from "@relayrunner/provider-api/runner-prices.json";
import priceFileExample from "@relayrunner/provider-api/examples/runner-prices.v2.json";
import { openApi } from "../openapi";
import { adapterReference } from "./adapter";
import { buildReference, type Options, type Reference } from "./model";

export interface ApiReferencePage {
  /** The page's path without a leading slash, the same as its Starlight route id. */
  id: string;
  title: string;
  description: string;
  doc: unknown;
  specUrl: string;
  back: { label: string; href: string };
  options?: Options;
  /** A reference built some other way than from an OpenAPI document, such as the adapter's. */
  build?: () => Reference;
  /** The intro's side box: the API's base URL, unless this names something else to show. */
  aside?: { label: string; value: string };
  /** The spec link's text. */
  specLabel?: string;
}

export const AGENT_API_REFERENCE: ApiReferencePage = {
  id: "docs/reference/api/routes",
  title: "API reference",
  description: "Every route in the RelayRunner API, with its parameters and responses.",
  doc: openApi,
  specUrl: "/openapi.json",
  back: { label: "RelayRunner API", href: "/docs/reference/api" },
};

// The price file has no endpoint of its own: you host it, and RelayRunner reads it.
const PRICE_FILE = `Version 2 of the price file says what machines you run, what each costs and how you bill it. Host it at \`https://<your-domain>/.well-known/runner-prices.json\`, or any \`https\` URL on a domain you control, and send the URL when you [go live](/docs/providers/provider-api#go-live). RelayRunner syncs it each day. Its [JSON Schema](/schemas/runner-prices.json) lets your editor or CI check it.

- **Skipped prices.** A price RelayRunner can't use yet, such as one with an item, unit or scope it doesn't route, terms past the routed caps or an unregistered rate id, is skipped, and the rest are read.
- **Rejected files.** The whole file is ignored, and your current prices stay, when it isn't JSON, has an unknown top-level field, lists one rate twice for the same \`from\` day, or has no price RelayRunner can use.
- **Price changes.** Price changes should be normal market adjustments, not real-time moves that follow demand. To announce a change ahead of time, list the new price with its \`from\` day next to the current one; once that day comes, the dated price takes over.
- **Which price a lease pays.** Each usage line is priced at its machine's listed price in force on the UTC day of the lease's \`accepted_at\`.

A service listed on the customer's own account publishes [version 1](/docs/providers/publish-prices) instead.`;

export const PROVIDER_API_REFERENCE: ApiReferencePage = {
  id: "docs/providers/api",
  title: "Provider API reference",
  description: "Every Provider API v1 endpoint, with its schemas, answers and errors.",
  doc: providerSpec,
  specUrl: "/schemas/provider-api-v1.openapi.json",
  back: { label: "Provider API guide", href: "/docs/providers/provider-api" },
  options: {
    models: { Runners: "Lease", Usage: "Usage" },
    headers: ["Authorization: Bearer $PROVIDER_KEY"],
    objects: [
      {
        name: "Price file",
        object: "price file",
        description: PRICE_FILE,
        doc: priceFileSchema,
        schema: "#/$defs/version2",
        example: priceFileExample,
        expanded: true,
      },
    ],
  },
};

export const API_REFERENCE_PAGES = [AGENT_API_REFERENCE, PROVIDER_API_REFERENCE];

export const ADAPTER_REFERENCE: ApiReferencePage = {
  id: "docs/providers/adapter-reference",
  title: "Adapter reference",
  description: "Every call and type of the provider adapter interface.",
  doc: null,
  specUrl: "https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts",
  specLabel: "Source (TypeScript)",
  back: { label: "Adapter guide", href: "/docs/providers/adapters" },
  build: adapterReference,
  aside: { label: "Package", value: "@relayrunner/provider-adapter" },
};

/** The reference a page shows. */
export const referenceOf = (page: ApiReferencePage): Reference =>
  page.build ? page.build() : buildReference(page.doc, page.options);

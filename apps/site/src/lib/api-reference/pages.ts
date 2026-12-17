/*
 * The site's API reference pages. Each renders at its path (ApiReference.astro) and also has a
 * .md and a .txt version built from the same spec (src/pages/docs/**\/*.md.ts and *.txt.ts), like
 * the docs pages do (src/lib/agent-docs.ts).
 */
import providerSpec from "@relayrunner/provider-api/provider-api-v1.openapi.json";
import priceFileSchema from "@relayrunner/provider-api/runner-prices.json";
import priceFileExample from "@relayrunner/provider-api/examples/runner-prices.v2.json";
import { openApi } from "../openapi";
import type { Options } from "./model";

export interface ApiReferencePage {
  /** The page's path without a leading slash, the same as its Starlight route id. */
  id: string;
  title: string;
  description: string;
  doc: unknown;
  specUrl: string;
  back: { label: string; href: string };
  options?: Options;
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
const PRICE_FILE = `Version 2 of the price file says what machines you run, what each costs and how you bill it. Host it at \`https://<your-domain>/.well-known/runner-prices.json\`, or any \`https\` URL on a domain you control, and send the URL when you [go live](/docs/providers/provider-api#go-live). RelayRunner reads it daily and before it starts a lease. Its [JSON Schema](/schemas/runner-prices.json) lets your editor or CI check it.

- **Skipped rows.** A row RelayRunner can't use yet, such as one with an item, unit or scope it doesn't route, terms past the routed caps or an unregistered rate id, is skipped, and the rest are read.
- **Rejected files.** The whole file is ignored, and your current prices stay, when it isn't JSON, has an unknown top-level field, lists one rate twice for the same \`from\` day, or has no row RelayRunner can use.
- **Price changes.** List a new price with its \`from\` day next to the current one; once that day comes, the dated row takes over. An increase needs a \`from\` day at least 7 days after RelayRunner first reads it. A change applies on its own when it starts today or later and is between half and double the current price; anything else waits for a maintainer.
- **Which price a lease pays.** Each usage line is priced from its rate's row in force on the UTC day of the lease's \`accepted_at\`.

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
      },
    ],
  },
};

export const API_REFERENCE_PAGES = [AGENT_API_REFERENCE, PROVIDER_API_REFERENCE];

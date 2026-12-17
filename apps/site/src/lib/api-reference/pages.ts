/*
 * The site's API reference pages. Each renders at its path (ApiReference.astro) and also has a
 * .md and a .txt version built from the same spec (src/pages/docs/**\/*.md.ts and *.txt.ts), like
 * the docs pages do (src/lib/agent-docs.ts).
 */
import providerSpec from "@relayrunner/provider-api/provider-api-v1.openapi.json";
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
  },
};

export const API_REFERENCE_PAGES = [AGENT_API_REFERENCE, PROVIDER_API_REFERENCE];

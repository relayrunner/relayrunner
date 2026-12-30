// Every provider RelayRunner knows by id, in the order lists show them: the runner clouds in
// providers/catalog (its order.json), then the places a job runs that aren't one. Its own module,
// so the files that build index.ts's tables can read it before index.ts has run.
import { CATALOG_IDS } from "@relayrunner/provider-catalog";

export const PROVIDER_IDS = [
  ...CATALOG_IDS,
  "github",
  "cloudflare",
  "modal",
  "mock",
  "pcplace",
  "other",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

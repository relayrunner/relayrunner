/**
 * GET /api/provider-trust: whether each listed provider is Verified or Community, with the facts
 * its hover card shows, for the site's /integrations pages (apps/site/public/provider-trust.js).
 * Public, like /api/status: the site is static and reads this from relayrunner.dev. Only providers
 * an operator has labelled, and only ones users are offered (Live).
 */
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import { Hono } from "hono";
import type { AppEnv } from "../../app.ts";
import { createDb } from "../../db/index.ts";
import { loadCatalog } from "../catalog/provider-catalog.ts";

/** What the site shows for one provider. Facts the provider hasn't given are null. */
export type PublicTrust = Pick<CatalogProvider, "trust"> & {
  operatingSince: string | null;
  soc2: string | null;
  zeroDataRetention: string | null;
  region: string | null;
  regionOther: string | null;
  privacyPolicyUrl: string | null;
  termsUrl: string | null;
  dataPolicyUrl: string | null;
};

export function publicTrust(catalog: readonly CatalogProvider[]): Record<string, PublicTrust> {
  return Object.fromEntries(
    catalog
      .filter((p) => p.trust && p.status === "live")
      .map((p) => {
        const c = p.compliance;
        return [
          p.id,
          {
            trust: p.trust,
            operatingSince: c?.operatingSince ?? null,
            soc2: c?.soc2 ?? null,
            zeroDataRetention: c?.zeroDataRetention ?? null,
            region: c?.region ?? null,
            regionOther: c?.regionOther ?? null,
            privacyPolicyUrl: c?.privacyPolicyUrl ?? null,
            termsUrl: c?.termsUrl ?? null,
            dataPolicyUrl: c?.dataPolicyUrl ?? null,
          },
        ];
      }),
  );
}

export const providerTrustRoutes = new Hono<AppEnv>().get("/", async (c) => {
  c.header("access-control-allow-origin", "*");
  c.header("cache-control", "public, max-age=300");
  return c.json({ providers: publicTrust(await loadCatalog(createDb(c.env.DB))) });
});

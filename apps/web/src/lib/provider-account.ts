import type { RatePrices } from "@relayrunner/providers";
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import type { PriceCheckStatus, ProviderFields } from "@/lib/admin";
import { api } from "@/lib/api";

/** GET /api/provider-account: the listing of the provider this workspace speaks for. */
export type ProviderAccount = {
  provider: CatalogProvider;
  /** The price check's last run for it, or null before the first. */
  check: Omit<PriceCheckStatus, "provider"> | null;
  /** Its rates, each with every price it has had or will have, oldest first. */
  prices: RatePrices[];
  /** Prices the check found that wait for an operator, such as a change of more than 2x. */
  waiting: { rate: string; usd: number; from: string }[];
};

/** What an owner or admin edits about the listing. Blank links are removed. */
export type ListingFields = Pick<
  ProviderFields,
  "summary" | "setup" | "dashboardUrl" | "docsUrl" | "logoUrl" | "priceUrl"
>;

// The web app can deploy (or preview) before the API that answers with `prices`, so it starts empty.
async function account(path: string, init?: RequestInit): Promise<ProviderAccount> {
  const body = await api<Omit<ProviderAccount, "prices"> & { prices?: RatePrices[] }>(path, init);
  return { ...body, prices: body.prices ?? [] };
}

/** An operator names `provider` to open any provider's console; everyone else gets their own. */
export function getProviderAccount(provider?: string) {
  return account(
    provider ? `/provider-account?provider=${encodeURIComponent(provider)}` : "/provider-account",
  );
}

export function saveListing(fields: ListingFields) {
  return account("/provider-account", { method: "PUT", body: JSON.stringify(fields) });
}

export function hideListing() {
  return account("/provider-account/hide", { method: "POST" });
}

export function checkPriceFile() {
  return account("/provider-account/check", { method: "POST" });
}

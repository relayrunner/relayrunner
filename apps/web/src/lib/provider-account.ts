import type { RatePrices } from "@relayrunner/providers";
import type { CatalogProvider, ProviderCompliance } from "@relayrunner/providers/catalog";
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

/**
 * Where a console's calls go: a provider's own workspace uses /provider-account, and an operator
 * opening any other provider's console uses the admin route for it.
 */
export function consoleApi(provider: string, own: string | null) {
  return provider === own
    ? "/provider-account"
    : `/admin/provider-account/${encodeURIComponent(provider)}`;
}

export function getProviderAccount(base: string) {
  return account(base);
}

export function saveListing(base: string, fields: ListingFields) {
  return account(base, { method: "PUT", body: JSON.stringify(fields) });
}

export function saveCompliance(base: string, compliance: ProviderCompliance) {
  return account(`${base}/compliance`, { method: "PUT", body: JSON.stringify(compliance) });
}

export function hideListing(base: string) {
  return account(`${base}/hide`, { method: "POST" });
}

export function checkPriceFile(base: string) {
  return account(`${base}/check`, { method: "POST" });
}

/** GET <console>/api: how RelayRunner calls the provider's API, and which key is saved. */
export type ProviderApiSettings = {
  /** `api`: the provider implements the Provider API, so it saves a base URL too. `adapter`: its
   * own adapter knows its API, so it only saves a key. */
  kind: "api" | "adapter";
  baseUrl: string | null;
  /** The saved key's last four characters. The key itself never comes back. */
  keyHint: string | null;
  updatedAt: number | null;
};

export function getProviderApi(base: string) {
  return api<ProviderApiSettings>(`${base}/api`);
}

/** Saves the base URL (Provider API providers only), and the key when one is given; a blank key
 * keeps the saved one. */
export function saveProviderApi(base: string, input: { baseUrl?: string; apiKey?: string }) {
  return api<ProviderApiSettings>(`${base}/api`, { method: "PUT", body: JSON.stringify(input) });
}

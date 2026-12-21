// How the dashboard names and shows the three usage methods (Admin › Providers turns each on or
// off per provider): the provider's own subscription through its GitHub App, the workspace's own
// key through our adapter, and RelayRunner's account paid from the workspace balance.
import type { UsageMethod } from "@relayrunner/providers/catalog";
import { queryOptions } from "@tanstack/react-query";
import { KeyRoundIcon, TicketIcon, WalletIcon } from "lucide-react";
import { leasesHosted } from "@relayrunner/providers/sandbox";
import { formatMicros, readBalance } from "@/lib/balance";
import { providerInfo } from "@/lib/provider-catalog";

export const METHOD_LABELS: Record<UsageMethod, { label: string; icon: typeof WalletIcon }> = {
  subscription: { label: "Subscription", icon: TicketIcon },
  byok: { label: "Your key", icon: KeyRoundIcon },
  balance: { label: "Balance", icon: WalletIcon },
};

// Subscription, then your key, then the balance: the order the Router tries them in.
export const METHOD_ORDER: UsageMethod[] = ["subscription", "byok", "balance"];

/** The workspace balance, or null for members, who can't read it. */
export const balanceQuery = queryOptions({
  queryKey: ["balance"],
  queryFn: () => readBalance().catch(() => null),
});

/** A balance in whole cents, as headings show it. */
export const balanceText = (micros: number) => formatMicros(Math.floor(micros / 10_000) * 10_000);

/**
 * Whether the Router pays for a hosted provider's step from the balance, leasing a machine with
 * the provider's adapter: its Balance method is on, and the workspace can't use its subscription
 * there (that method is off, or the org hasn't installed the provider's GitHub App).
 */
export function viaBalance(key: string, installedApps: readonly string[] | null) {
  if (!leasesHosted(key)) return false;
  const { methods } = providerInfo(key);
  if (methods.balance !== true) return false;
  return methods.subscription === false || (!!installedApps && !installedApps.includes(key));
}

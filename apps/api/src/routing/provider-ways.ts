// The ways to use a provider that operators turned off (Admin › Providers, `ways` on the catalog)
// skip its steps with way_off, so a provider can stay live through one way while another, such as
// a new adapter paid from the balance, isn't offered yet.
import { type CatalogProvider, type ProviderWay } from "@relayrunner/providers/catalog";
import { isApiProvider, isSandboxProvider } from "@relayrunner/providers/sandbox";
import type { WalkOrder } from "./routing.ts";

/**
 * The way a runner order step uses its provider: a Provider API provider runs on RelayRunner's
 * account and the balance, a sandbox provider on the workspace's connected key, and a hosted one
 * on the workspace's own subscription through its labels. Machines and GitHub have none.
 */
export function stepWay(key: string): ProviderWay | null {
  if (key === "machine" || key === "github") return null;
  if (isApiProvider(key)) return "balance";
  if (isSandboxProvider(key)) return "key";
  return "subscription";
}

/** The order with `wayOff` on each step whose provider has its way turned off. */
export function wayOffOrder(order: WalkOrder, catalog: readonly CatalogProvider[]): WalkOrder {
  const off = (key: string) => {
    const way = stepWay(key);
    // Only a switch an operator turned off: a way the list doesn't know about keeps routing.
    return way !== null && catalog.find((p) => p.id === key)?.ways[way] === false;
  };
  if (!order.steps.some((step) => off(step.key))) return order;
  return {
    ...order,
    steps: order.steps.map((step) => (off(step.key) ? { ...step, wayOff: true } : step)),
  };
}

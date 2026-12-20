// The methods to use a provider that operators turned off (Admin › Providers, `methods` on the catalog)
// skip its steps with method_disabled, so a provider can stay live through one method while another, such as
// a new adapter paid from the balance, isn't offered yet.
import { type CatalogProvider, type UsageMethod } from "@relayrunner/providers/catalog";
import { isApiProvider, isSandboxProvider } from "@relayrunner/providers/sandbox";
import type { WalkOrder } from "./routing.ts";

/**
 * The method a runner order step uses its provider: a Provider API provider runs on RelayRunner's
 * account and the balance, a sandbox provider on the workspace's connected key, and a hosted one
 * on the workspace's own subscription through its labels. Machines and GitHub have none.
 */
export function stepMethod(key: string): UsageMethod | null {
  if (key === "machine" || key === "github") return null;
  if (isApiProvider(key)) return "balance";
  if (isSandboxProvider(key)) return "byok";
  return "subscription";
}

/** The order with `methodDisabled` on each step whose provider has its method turned off. */
export function methodDisabledOrder(
  order: WalkOrder,
  catalog: readonly CatalogProvider[],
): WalkOrder {
  const off = (key: string) => {
    const method = stepMethod(key);
    // Only a switch an operator turned off: a method the list doesn't know about keeps routing.
    return method !== null && catalog.find((p) => p.id === key)?.methods[method] === false;
  };
  if (!order.steps.some((step) => off(step.key))) return order;
  return {
    ...order,
    steps: order.steps.map((step) => (off(step.key) ? { ...step, methodDisabled: true } : step)),
  };
}

// The methods to use a provider that operators turned off (Admin › Providers, `methods` on the catalog)
// skip its steps with method_disabled, so a provider can stay live through one method while another
// isn't offered yet. The Balance step checks its providers' Balance method itself, at the pick.
import { type CatalogProvider, stepMethod } from "@relayrunner/providers/catalog";
import type { WalkOrder } from "./routing.ts";

export { stepMethod };

/** The order with `methodDisabled` on each step whose provider's method operators turned off. */
export function methodDisabledOrder(
  order: WalkOrder,
  catalog: readonly CatalogProvider[],
): WalkOrder {
  // Only a switch an operator turned off: a method the list doesn't know about keeps routing.
  const off = (key: string) => {
    const method = stepMethod(key);
    return method !== null && catalog.find((p) => p.id === key)?.methods[method] === false;
  };
  if (!order.steps.some((step) => off(step.key))) return order;
  return {
    ...order,
    steps: order.steps.map((step) => (off(step.key) ? { ...step, methodDisabled: true } : step)),
  };
}

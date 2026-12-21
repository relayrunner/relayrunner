// The methods to use a provider that operators turned off (Admin › Providers, `methods` on the catalog)
// skip its steps with method_disabled, so a provider can stay live through one method while another, such as
// a new adapter paid from the balance, isn't offered yet. A hosted provider with an adapter and its
// Balance method on can also be leased from on RelayRunner's account, so its steps get `balance`.
import { type CatalogProvider, stepMethod } from "@relayrunner/providers/catalog";
import { leasesHosted } from "@relayrunner/providers/sandbox";
import type { WalkOrder } from "./routing.ts";

export { stepMethod };

/**
 * The order with each step's methods applied: `methodDisabled` on a step whose provider has no
 * method left on, `balance` on a hosted step its provider's balance method can take, and
 * `subscriptionOff` on one whose subscription method operators turned off.
 */
export function methodDisabledOrder(
  order: WalkOrder,
  catalog: readonly CatalogProvider[],
): WalkOrder {
  const methodsOf = (key: string) => catalog.find((p) => p.id === key)?.methods;
  const marks = (key: string) => {
    const method = stepMethod(key);
    if (method === null) return null;
    const methods = methodsOf(key);
    // Only a switch an operator turned off: a method the list doesn't know about keeps routing.
    const off = methods?.[method] === false;
    const balance = leasesHosted(key) && methods?.balance === true;
    if (balance) return off ? { balance, subscriptionOff: true } : { balance };
    return off ? { methodDisabled: true } : null;
  };
  if (!order.steps.some((step) => marks(step.key))) return order;
  return {
    ...order,
    steps: order.steps.map((step) => ({ ...step, ...marks(step.key) })),
  };
}

/**
 * Paid plans through Stripe: Checkout to subscribe, the customer portal to manage a subscription,
 * and reading which plan a subscription puts a workspace on.
 *
 * Stripe owns prices and subscriptions; plans.ts owns what each plan allows. Each plan price carries
 * the PlanId twice: as its lookup key, which Checkout uses to find the current price, and as
 * `metadata.plan`, which says which plan a subscription pays for. To change a plan's price, create a
 * new price with the same metadata and move the lookup key to it (`transfer_lookup_key`). Existing
 * subscriptions keep their old price, which keeps its metadata, so they stay on the plan.
 */
import type Stripe from "stripe";
import { AppError } from "@relayrunner/errors";
import { isPlanId, type PlanId } from "./plans.ts";

/** Grace after a paid period ends, so a renewal whose webhook arrives late doesn't drop the plan. */
const RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Stripe wants a Checkout trial to end at least 48 hours out; the rest is for opening the page. */
const MIN_TRIAL_MS = 48 * 60 * 60 * 1000 + 10 * 60 * 1000;

/**
 * When someone who subscribes now, partway through a trial that ends at `trialEndsAt`, first pays:
 * when the trial ends, so they keep its remaining days. Null is right away, with no trial or one
 * that ends too soon for Stripe to wait for.
 */
export const firstChargeAt = (trialEndsAt: Date | null, now = Date.now()) =>
  trialEndsAt && trialEndsAt.getTime() - now >= MIN_TRIAL_MS ? trialEndsAt : null;

/** Subscription statuses that keep the plan: paid up, on trial, or retrying a failed payment. */
const KEEPS_PLAN = new Set(["active", "trialing", "past_due"]);

/** Whether a subscription in this status keeps its workspace on the plan. */
export const keepsPlan = (status: string | null) => status !== null && KEEPS_PLAN.has(status);

/** A new customer for a workspace. Its id goes in the customer's metadata, for the dashboard. */
export async function createCustomer(
  stripe: Stripe,
  workspace: { id: string; name: string },
  email: string,
): Promise<string> {
  const customer = await stripe.customers.create(
    { name: workspace.name, email, metadata: { workspace_id: workspace.id } },
    // One customer per workspace, even if two people press Upgrade at once.
    { idempotencyKey: `workspace-customer-${workspace.id}` },
  );
  return customer.id;
}

/**
 * A Checkout page that subscribes the customer to `plan`, paying first at `firstCharge`
 * (firstChargeAt) or right away without one. Answers its URL.
 */
export async function checkoutUrl(
  stripe: Stripe,
  {
    customerId,
    plan,
    workspaceId,
    firstCharge,
    returnUrl,
  }: {
    customerId: string;
    plan: PlanId;
    workspaceId: string;
    firstCharge: Date | null;
    returnUrl: string;
  },
): Promise<string> {
  const { data } = await stripe.prices.list({ lookup_keys: [plan], active: true, limit: 1 });
  const price = data[0];
  // A price without the plan in its metadata would bill a subscription the webhook can't place.
  if (!price || price.metadata.plan !== plan) throw new AppError("STRIPE_PRICE_MISSING");
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: workspaceId,
    line_items: [{ price: price.id, quantity: 1 }],
    subscription_data: {
      metadata: { workspace_id: workspaceId },
      ...(firstCharge && { trial_end: Math.floor(firstCharge.getTime() / 1000) }),
    },
    success_url: `${returnUrl}?checkout=done`,
    cancel_url: returnUrl,
  });
  // Hosted Checkout sessions always have a URL.
  return session.url!;
}

/** The customer portal, where the customer changes their card, sees invoices or cancels. */
export async function portalUrl(
  stripe: Stripe,
  { customerId, returnUrl }: { customerId: string; returnUrl: string },
): Promise<string> {
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });
  return session.url;
}

/** When a subscription set to cancel stops, or null while it renews. */
export function subscriptionCancelsAt(subscription: Stripe.Subscription): Date | null {
  const periodEnd = subscription.cancel_at_period_end
    ? subscription.items.data[0]?.current_period_end
    : null;
  const at = subscription.cancel_at ?? periodEnd;
  return at ? new Date(at * 1000) : null;
}

/**
 * The plan a subscription puts its workspace on, until when; null when it should be back on free
 * (canceled, unpaid, never paid). The plan comes from the price's `metadata.plan`, never its lookup
 * key, which moves to a new price when the plan's price changes.
 */
export function subscriptionPlan(
  subscription: Stripe.Subscription,
): { plan: PlanId; endsAt: Date } | null {
  if (!keepsPlan(subscription.status)) return null;
  const item = subscription.items.data[0];
  const price = subscriptionPrice(subscription);
  if (!item || !price) return null;
  return {
    plan: price.plan,
    endsAt: new Date(item.current_period_end * 1000 + RENEWAL_GRACE_MS),
  };
}

/**
 * The plan a subscription's price is for and what it costs a month, whatever the subscription's
 * status. Null when the price names no paid plan; `amountCents` is null without a fixed amount.
 */
export function subscriptionPrice(
  subscription: Stripe.Subscription,
): { plan: PlanId; amountCents: number | null } | null {
  const price = subscription.items.data[0]?.price;
  const plan = price?.metadata?.plan;
  if (!price || !isPlanId(plan) || plan === "free") return null;
  return { plan, amountCents: price.unit_amount ?? null };
}

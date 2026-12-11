// Paid plans through Stripe (docs/stripe.md). A workspace's Stripe customer and subscription live in
// workspace_billing; the plan the subscription pays for goes in workspace_plan, ending with the
// paid period plus a grace period, so a missed renewal webhook drops the plan rather than keeping it.
import {
  type Stripe,
  type StripeEvent,
  type StripeHandler,
  stripeClient,
  subscriptionPlan,
} from "@relayrunner/billing";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "./db/index.ts";
import type { Env } from "./env.ts";
import { log } from "./log.ts";
import { setWorkspacePlan } from "./workspace-plan.ts";

const table = schema.workspaceBilling;

/** Stripe fields hold either an id or the expanded object. */
const idOf = (value: string | { id: string } | null) =>
  typeof value === "string" ? value : (value?.id ?? null);

/** Marks workspace_plan rows a subscription wrote, so ending it never clears an operator's plan. */
const STRIPE_REASON = "stripe";

/** The workspace's Stripe customer id, or null. Null until the table's migration has run. */
export async function stripeCustomerId(db: Db, workspaceId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ id: table.stripeCustomerId })
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1);
    return row?.id ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** Saves the workspace's customer, keeping any subscription already recorded. */
export async function saveStripeCustomer(db: Db, workspaceId: string, customerId: string) {
  await db
    .insert(table)
    .values({ workspaceId, stripeCustomerId: customerId, updatedAt: new Date() })
    .onConflictDoNothing({ target: table.workspaceId });
}

/**
 * Brings the workspace up to date with the subscription as Stripe has it now. Reads it fresh rather
 * than trusting the event's copy, since Stripe can deliver events out of order. Safe to run twice.
 */
export async function syncSubscription(stripe: Stripe, db: Db, subscriptionId: string) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const customerId = idOf(subscription.customer)!;
  const workspaceId = await subscriptionWorkspace(db, subscription, customerId);
  if (!workspaceId) {
    log.warn("stripe.subscription_unmatched", "stripe subscription matches no workspace", {
      subscriptionId,
      customerId,
    });
    return;
  }

  const billing = {
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscription.id,
    subscriptionStatus: subscription.status,
    updatedAt: new Date(),
  };
  await db
    .insert(table)
    .values({ workspaceId, ...billing })
    .onConflictDoUpdate({
      target: table.workspaceId,
      set: billing,
      // One checkout sends several events: write only when something changed.
      setWhere: or(
        ne(table.stripeCustomerId, customerId),
        sql`${table.stripeSubscriptionId} is not ${subscription.id}`,
        sql`${table.subscriptionStatus} is not ${subscription.status}`,
      ),
    });

  const paid = subscriptionPlan(subscription);
  if (paid) {
    await setWorkspacePlan(db, workspaceId, {
      ...paid,
      operatorId: null,
      reason: STRIPE_REASON,
    });
    return;
  }
  // Back to free, unless an operator set the plan the workspace is on now.
  await db
    .delete(schema.workspacePlan)
    .where(
      and(
        eq(schema.workspacePlan.workspaceId, workspaceId),
        eq(schema.workspacePlan.reason, STRIPE_REASON),
      ),
    );
}

/** The workspace a subscription pays for: from its metadata (set at Checkout), else its customer. */
async function subscriptionWorkspace(
  db: Db,
  subscription: Stripe.Subscription,
  customerId: string,
): Promise<string | null> {
  const fromMetadata = subscription.metadata.workspace_id;
  if (fromMetadata) {
    const [row] = await db
      .select({ id: schema.workspace.id })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, fromMetadata))
      .limit(1);
    if (row) return row.id;
  }
  const [row] = await db
    .select({ id: table.workspaceId })
    .from(table)
    .where(eq(table.stripeCustomerId, customerId))
    .limit(1);
  return row?.id ?? null;
}

/** The webhook's handlers for the events that change a workspace's plan. */
export function stripeHandlers(env: Env, db: Db): Record<string, StripeHandler> {
  const sync = async (id: string | null) => {
    if (id) await syncSubscription(await stripeClient(env), db, id);
  };
  const onSubscription = (event: StripeEvent) =>
    sync((event.data.object as Stripe.Subscription).id);
  return {
    "checkout.session.completed": (event) =>
      sync(idOf((event.data.object as Stripe.Checkout.Session).subscription)),
    "customer.subscription.created": onSubscription,
    "customer.subscription.updated": onSubscription,
    "customer.subscription.deleted": onSubscription,
  };
}

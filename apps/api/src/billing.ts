// Paid plans through Stripe (docs/stripe.md). A workspace's Stripe customer and subscription live in
// workspace_billing; the plan the subscription pays for goes in workspace_plan, ending with the
// paid period plus a grace period, so a missed renewal webhook drops the plan rather than keeping it.
import {
  type Stripe,
  type StripeEvent,
  type StripeHandler,
  keepsPlan,
  stripeClient,
  subscriptionCancelsAt,
  subscriptionPlan,
  subscriptionPrice,
} from "@relayrunner/billing";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { onAutoTopUpIntent, onSaveCardSession } from "./auto-top-up.ts";
import { onTopUpSession } from "./balance.ts";
import { onChargeRefunded, onDisputeClosed, onDisputeCreated } from "./reversals.ts";
import { schema, type Db } from "./db/index.ts";
import type { Env } from "./env.ts";
import { log } from "./log.ts";
import { enqueueOperatorPing, type PlanChange } from "./operator/ping-queue.ts";
import { setWorkspacePlan, STRIPE_REASON } from "./workspace-plan.ts";

const table = schema.workspaceBilling;

/** Stripe fields hold either an id or the expanded object. */
const idOf = (value: string | { id: string } | null) =>
  typeof value === "string" ? value : (value?.id ?? null);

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
    cancelsAt: subscriptionCancelsAt(subscription),
    updatedAt: new Date(),
  };
  const [[before], written] = await db.batch([
    db
      .select({
        stripeSubscriptionId: table.stripeSubscriptionId,
        subscriptionStatus: table.subscriptionStatus,
        cancelsAt: table.cancelsAt,
      })
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1),
    db
      .insert(table)
      .values({ workspaceId, ...billing })
      .onConflictDoUpdate({
        target: table.workspaceId,
        set: billing,
        // One checkout sends several events: write only when something changed.
        setWhere: or(
          ne(table.stripeCustomerId, customerId),
          sql`${table.stripeSubscriptionId} is distinct from ${subscription.id}`,
          sql`${table.subscriptionStatus} is distinct from ${subscription.status}`,
          sql`${table.cancelsAt} is distinct from ${billing.cancelsAt?.getTime() ?? null}`,
        ),
      })
      .returning({ workspaceId: table.workspaceId }),
  ]);
  // Only the event that wrote the change tells operators, so a checkout's several events ping once.
  const change = written.length > 0 ? subscriptionChange(before, billing) : null;
  const price = subscriptionPrice(subscription);
  if (change && price)
    await enqueueOperatorPing({
      kind: "plan_changed",
      change,
      workspaceId,
      subscriptionId: subscription.id,
      ...price,
      status: subscription.status,
      endsAt: billing.cancelsAt?.getTime() ?? null,
      at: billing.updatedAt.getTime(),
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

type SubscriptionState = Pick<
  typeof table.$inferSelect,
  "stripeSubscriptionId" | "subscriptionStatus" | "cancelsAt"
>;

/** What operators hear about going from `before` to `after`, or null for nothing worth a ping. */
function subscriptionChange(
  before: SubscriptionState | undefined,
  after: SubscriptionState,
): PlanChange["change"] | null {
  const had =
    before?.stripeSubscriptionId === after.stripeSubscriptionId &&
    keepsPlan(before.subscriptionStatus);
  if (!keepsPlan(after.subscriptionStatus))
    // One that was canceled ahead of time was already announced.
    return had && !before?.cancelsAt ? "ended" : null;
  if (!had) return "subscribed";
  if (!before?.cancelsAt === !after.cancelsAt) return null;
  return after.cancelsAt ? "canceled" : "resumed";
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

/**
 * The webhook's handlers: the events that change a workspace's plan, finished balance top-ups
 * (src/balance.ts), and refunds and disputes (src/reversals.ts). A card top-up is paid when its
 * Checkout completes; the async event covers a payment that settles later.
 */
export function stripeHandlers(env: Env, db: Db): Record<string, StripeHandler> {
  const sync = async (id: string | null) => {
    if (id) await syncSubscription(await stripeClient(env), db, id);
  };
  const onSubscription = (event: StripeEvent) =>
    sync((event.data.object as Stripe.Subscription).id);
  const onCheckout = async (event: StripeEvent) => {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode === "payment") await onTopUpSession(await stripeClient(env), db, session);
    else if (session.mode === "setup")
      await onSaveCardSession(await stripeClient(env), db, session);
    else await sync(idOf(session.subscription));
  };
  const onDisputeOpened = async (event: StripeEvent) =>
    onDisputeCreated(await stripeClient(env), db, (event.data.object as Stripe.Dispute).id);
  return {
    "checkout.session.completed": onCheckout,
    "checkout.session.async_payment_succeeded": onCheckout,
    "payment_intent.succeeded": async (event) =>
      onAutoTopUpIntent(await stripeClient(env), db, event.data.object as Stripe.PaymentIntent),
    "customer.subscription.created": onSubscription,
    "customer.subscription.updated": onSubscription,
    "customer.subscription.deleted": onSubscription,
    "charge.refunded": async (event) =>
      onChargeRefunded(await stripeClient(env), db, event.data.object as Stripe.Charge),
    "charge.dispute.created": onDisputeOpened,
    // An inquiry that escalates gets no second `created`.
    "charge.dispute.funds_withdrawn": onDisputeOpened,
    "charge.dispute.closed": async (event) =>
      onDisputeClosed(await stripeClient(env), db, (event.data.object as Stripe.Dispute).id),
  };
}

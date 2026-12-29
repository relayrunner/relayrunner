// Refunds and disputes (docs/stripe.md). A workspace pays through Stripe two ways: its plan's
// subscription, and top-ups (by hand or by auto top-up) that credit its balance. A refund or
// dispute names a charge, and the charge's PaymentIntent tells which: a top-up's credit is keyed by
// it (balance_credit.stripe_payment_intent_id), and any other charge is a plan payment.
//
// For a top-up, the money comes off the balance as a balance_adjustment: each refund once, keyed by
// the Refund's id, and a dispute once Stripe takes the money, put back if the dispute is won. It
// comes off in full, even when it was already spent and the balance goes below zero; paid jobs then
// skip the workspace until it tops up again. Auto top-up turns off, so a refunded or disputed card
// is never charged again on its own. A plan payment leaves the balance alone: the plan follows the
// subscription (src/billing.ts). Every refund and dispute posts to the ops Slack either way.
import type { Stripe } from "@relayrunner/billing";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "./db/index.ts";
import { log } from "./log.ts";
import { enqueueOperatorPing, type PaymentReversal } from "./operator/ping-queue.ts";

const MICROS_PER_CENT = 10_000;

/** Stripe fields hold either an id or the expanded object. */
const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : (value?.id ?? null);

type Credit = Pick<
  typeof schema.balanceCredit.$inferSelect,
  "id" | "workspaceId" | "githubAccountId"
>;

/** The balance credit a PaymentIntent paid for, or null when it isn't a top-up's. */
async function topUpCredit(db: Db, paymentIntentId: string | null): Promise<Credit | null> {
  if (!paymentIntentId) return null;
  const credit = schema.balanceCredit;
  const [row] = await db
    .select({
      id: credit.id,
      workspaceId: credit.workspaceId,
      githubAccountId: credit.githubAccountId,
    })
    .from(credit)
    .where(eq(credit.stripePaymentIntentId, paymentIntentId))
    .limit(1);
  return row ?? null;
}

/** The workspace a Stripe customer belongs to, for a plan payment's ping. */
async function customerWorkspace(db: Db, customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const billing = schema.workspaceBilling;
  const [row] = await db
    .select({ workspaceId: billing.workspaceId })
    .from(billing)
    .where(eq(billing.stripeCustomerId, customerId))
    .limit(1);
  return row?.workspaceId ?? null;
}

/** Writes an adjustment once per key. Answers whether this call wrote it. */
async function writeAdjustment(
  db: Db,
  credit: Credit,
  adjustment: {
    reason: "refund" | "dispute" | "dispute_won";
    amountCents: number;
    key: string;
    chargeId: string;
    objectId: string;
  },
): Promise<boolean> {
  const sign = adjustment.reason === "dispute_won" ? 1 : -1;
  const inserted = await db
    .insert(schema.balanceAdjustment)
    .values({
      id: crypto.randomUUID(),
      workspaceId: credit.workspaceId,
      githubAccountId: credit.githubAccountId,
      amountMicros: sign * adjustment.amountCents * MICROS_PER_CENT,
      reason: adjustment.reason,
      creditId: credit.id,
      idempotencyKey: adjustment.key,
      stripeChargeId: adjustment.chargeId,
      stripeObjectId: adjustment.objectId,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: schema.balanceAdjustment.idempotencyKey })
    .returning({ id: schema.balanceAdjustment.id });
  if (inserted.length === 0) return false;
  log.info("balance.adjusted", "a refund or dispute changed a balance", {
    workspaceId: credit.workspaceId,
    reason: adjustment.reason,
    amountCents: sign * adjustment.amountCents,
    stripeObjectId: adjustment.objectId,
  });
  return true;
}

/** Turns auto top-up off after a balance payment's refund or dispute, so the card isn't charged. */
async function stopAutoTopUp(db: Db, workspaceId: string, message: string) {
  const table = schema.autoTopUp;
  await db
    .update(table)
    .set({
      enabled: false,
      failure: "reversed",
      failureMessage: message,
      failedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(table.workspaceId, workspaceId), eq(table.enabled, true)));
}

/**
 * charge.refunded: each refund on the charge that went through, or is on its way, once. Re-reads
 * the charge's refunds from Stripe, since one event can cover several partial refunds.
 */
export async function onChargeRefunded(stripe: Stripe, db: Db, charge: Stripe.Charge) {
  const credit = await topUpCredit(db, idOf(charge.payment_intent));
  const workspaceId = credit?.workspaceId ?? (await customerWorkspace(db, idOf(charge.customer)));
  const refunds = await stripe.refunds.list({ charge: charge.id, limit: 100 });
  for (const refund of refunds.data) {
    if (refund.status !== "succeeded" && refund.status !== "pending") continue;
    const wrote = credit
      ? await writeAdjustment(db, credit, {
          reason: "refund",
          amountCents: refund.amount,
          key: refund.id,
          chargeId: charge.id,
          objectId: refund.id,
        })
      : true;
    if (!wrote) continue;
    if (credit) await stopAutoTopUp(db, credit.workspaceId, "A top-up was refunded.");
    await ping({
      reason: "refund",
      objectId: refund.id,
      workspaceId,
      customerId: idOf(charge.customer),
      amountCents: refund.amount,
      balance: credit !== null,
    });
  }
}

/** Takes a disputed top-up off the balance, once per dispute, however many events ask. */
async function takeDispute(db: Db, credit: Credit, dispute: Stripe.Dispute, chargeId: string) {
  const wrote = await writeAdjustment(db, credit, {
    reason: "dispute",
    amountCents: dispute.amount,
    key: `dispute:${dispute.id}`,
    chargeId,
    objectId: dispute.id,
  });
  if (wrote) await stopAutoTopUp(db, credit.workspaceId, "A top-up was disputed.");
}

/**
 * charge.dispute.created and charge.dispute.funds_withdrawn: Stripe takes a disputed payment's money
 * as the dispute opens. An inquiry (a `warning_` status) takes nothing unless it escalates, so it
 * only pings.
 */
export async function onDisputeCreated(stripe: Stripe, db: Db, disputeId: string) {
  const dispute = await stripe.disputes.retrieve(disputeId);
  const chargeId = idOf(dispute.charge)!;
  const credit = await topUpCredit(db, idOf(dispute.payment_intent));
  const inquiry = dispute.status.startsWith("warning_");
  const customerId = await chargeCustomer(stripe, chargeId);
  const workspaceId = credit?.workspaceId ?? (await customerWorkspace(db, customerId));
  if (credit && !inquiry) await takeDispute(db, credit, dispute, chargeId);
  await ping({
    reason: inquiry ? "inquiry" : "dispute",
    objectId: dispute.id,
    workspaceId,
    customerId,
    amountCents: dispute.amount,
    balance: credit !== null,
    dueBy: dispute.evidence_details?.due_by ?? null,
  });
}

/**
 * charge.dispute.closed: a lost dispute stays off, and a won one goes back on. Either takes the money
 * off first if no earlier event did, so the balance ends up right in any order.
 */
export async function onDisputeClosed(stripe: Stripe, db: Db, disputeId: string) {
  const dispute = await stripe.disputes.retrieve(disputeId);
  if (dispute.status !== "won" && dispute.status !== "lost") return;
  const chargeId = idOf(dispute.charge)!;
  const credit = await topUpCredit(db, idOf(dispute.payment_intent));
  const customerId = await chargeCustomer(stripe, chargeId);
  const workspaceId = credit?.workspaceId ?? (await customerWorkspace(db, customerId));
  if (credit) {
    await takeDispute(db, credit, dispute, chargeId);
    if (dispute.status === "won")
      await writeAdjustment(db, credit, {
        reason: "dispute_won",
        amountCents: dispute.amount,
        key: `dispute_won:${dispute.id}`,
        chargeId,
        objectId: dispute.id,
      });
  }
  await ping({
    reason: dispute.status === "won" ? "dispute_won" : "dispute_lost",
    objectId: dispute.id,
    workspaceId,
    customerId,
    amountCents: dispute.amount,
    balance: credit !== null,
  });
}

/** A dispute names its charge; the charge names the customer. */
async function chargeCustomer(stripe: Stripe, chargeId: string): Promise<string | null> {
  const charge = await stripe.charges.retrieve(chargeId);
  return idOf(charge.customer);
}

function ping(reversal: Omit<PaymentReversal, "dueBy"> & { dueBy?: number | null }) {
  return enqueueOperatorPing({
    kind: "payment_reversed",
    ...reversal,
    dueBy: reversal.dueBy ?? null,
  });
}

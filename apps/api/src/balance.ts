// A workspace's prepaid balance (docs/stripe.md). Money goes on it through a Checkout payment, and
// a credit is written only once Stripe confirms the payment: from the webhook, or from the return
// page when the webhook is late. Both write through writeCredit, keyed by the PaymentIntent id, so
// a redelivered webhook or a race between the two credits once. Money comes off it as receipts for
// partner runners (src/receipts.ts) and as adjustments for refunds and disputes (src/reversals.ts).
// The balance is worked out when needed, and src/ledger.ts lists all three as one list.
import {
  confirmTopUp,
  readTopUpSession,
  type Stripe,
  type TopUpRefusal,
} from "@relayrunner/billing";
import type { Balance } from "@relayrunner/api-types";
import { API_PROVIDER_IDS, LEASED_HOSTED_IDS } from "@relayrunner/providers/sandbox";
import { eq, sql } from "drizzle-orm";
import { schema, type Db } from "./db/index.ts";
import { heldMicros } from "./holds.ts";
import { stripeCustomerId } from "./stripe-customer.ts";
import { log } from "./log.ts";
import { enqueueOperatorPing } from "./operator/ping-queue.ts";

const table = schema.balanceCredit;

/** Micros in a US cent. */
const MICROS_PER_CENT = 10_000;

/**
 * The workspace's balance, in millionths of a US dollar: its credits minus its receipts, plus its
 * adjustments (refunds and disputes take money off, src/reversals.ts). Holds
 * (src/holds.ts) keep new charges within it; receipts from before holds may have taken it below zero.
 */
export async function balanceMicros(db: Db, workspaceId: string): Promise<number> {
  const receipt = schema.receipt;
  const adjustment = schema.balanceAdjustment;
  const [[credits], [charges], [adjustments]] = await Promise.all([
    db
      .select({ total: sql<number>`coalesce(sum(${table.amountMicros}), 0)` })
      .from(table)
      .where(eq(table.workspaceId, workspaceId)),
    db
      .select({ total: sql<number>`coalesce(sum(${receipt.amountMicros}), 0)` })
      .from(receipt)
      .where(eq(receipt.workspaceId, workspaceId)),
    db
      .select({ total: sql<number>`coalesce(sum(${adjustment.amountMicros}), 0)` })
      .from(adjustment)
      .where(eq(adjustment.workspaceId, workspaceId)),
  ]);
  return (credits?.total ?? 0) - (charges?.total ?? 0) + (adjustments?.total ?? 0);
}

export async function readBalance(
  db: Db,
  workspaceId: string,
): Promise<Omit<Balance, "minTopUpUsd" | "maxTopUpUsd" | "autoTopUp">> {
  const [balance, held] = await Promise.all([
    balanceMicros(db, workspaceId),
    heldMicros(db, workspaceId),
  ]);
  const spendable = balance - held;
  // The same test the pick makes before pricing a lease (holdFits in src/holds.ts), so the Router
  // page warns about what it skips. A hold's size depends on the job's shape, so this is the floor.
  const lowFor = spendable > 0 ? [] : [...API_PROVIDER_IDS, ...LEASED_HOSTED_IDS];
  return { balanceMicros: balance, heldMicros: held, spendableMicros: spendable, lowFor };
}

export type TopUpResult = { credited: boolean } | { refused: TopUpRefusal };

/**
 * Reads a Checkout Session from Stripe and, when it's a paid top-up for `workspaceId` on the
 * workspace's own customer, writes its credit. Safe to run any number of times: a payment already
 * credited answers `credited: false`. A session that names another workspace or doesn't agree with
 * its payment is refused and logged, never credited.
 */
export async function recordTopUp(
  stripe: Stripe,
  db: Db,
  sessionId: string,
  workspaceId: string,
): Promise<TopUpResult> {
  const session = await readTopUpSession(stripe, sessionId);
  const confirmed = confirmTopUp(session, {
    workspaceId,
    customerId: await stripeCustomerId(db, workspaceId),
  });
  if ("refused" in confirmed) {
    if (confirmed.refused === "mismatch")
      log.error("balance.top_up_mismatch", "a top-up doesn't match its workspace or payment", {
        sessionId,
        workspaceId,
      });
    return confirmed;
  }

  const createdBy = confirmed.userId ? await existingUser(db, confirmed.userId) : null;
  const credited = await writeCredit(db, {
    workspaceId,
    amountCents: confirmed.amountCents,
    source: "stripe",
    paymentIntentId: confirmed.paymentIntentId,
    checkoutSessionId: confirmed.sessionId,
    customerId: confirmed.customerId,
    createdBy,
  });
  if (credited === null) return { refused: "mismatch" };
  return { credited };
}

/**
 * Writes the credit for a payment Stripe confirmed, keyed by its PaymentIntent id so a repeat does
 * nothing. Answers whether it wrote one, or null when the workspace is gone: Stripe keeps the
 * payment, and an operator refunds it from Stripe.
 */
export async function writeCredit(
  db: Db,
  credit: {
    workspaceId: string;
    amountCents: number;
    source: "stripe" | "auto_top_up";
    paymentIntentId: string;
    checkoutSessionId: string | null;
    customerId: string;
    createdBy: string | null;
  },
): Promise<boolean | null> {
  const { workspaceId, paymentIntentId } = credit;
  const [workspace] = await db
    .select({ accountId: schema.githubInstallation.accountId })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!workspace) {
    log.error("balance.top_up_no_workspace", "a paid top-up's workspace is gone", {
      paymentIntentId,
      workspaceId,
    });
    return null;
  }
  const inserted = await db
    .insert(table)
    .values({
      id: crypto.randomUUID(),
      workspaceId,
      githubAccountId: workspace.accountId,
      amountMicros: credit.amountCents * MICROS_PER_CENT,
      source: credit.source,
      idempotencyKey: paymentIntentId,
      stripePaymentIntentId: paymentIntentId,
      stripeCheckoutSessionId: credit.checkoutSessionId,
      stripeCustomerId: credit.customerId,
      createdBy: credit.createdBy,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: table.idempotencyKey })
    .returning({ id: table.id });
  const [row] = inserted;
  if (row) {
    log.info("balance.credited", "a top-up was credited", {
      workspaceId,
      paymentIntentId,
      amountCents: credit.amountCents,
      source: credit.source,
    });
    await enqueueOperatorPing({ kind: "balance_funded", creditId: row.id });
  }
  return Boolean(row);
}

// The user who started the top-up, if they still have an account: a deleted one leaves the credit
// without an author rather than failing the foreign key.
export async function existingUser(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The webhook's part: a finished top-up Checkout. The workspace comes from the session's metadata
 * and must own the session's customer, which recordTopUp checks. Anything that isn't a top-up is
 * left alone.
 */
export async function onTopUpSession(
  stripe: Stripe,
  db: Db,
  session: Stripe.Checkout.Session,
): Promise<void> {
  const workspaceId = session.metadata?.workspace_id;
  if (!workspaceId) return;
  await recordTopUp(stripe, db, session.id, workspaceId);
}

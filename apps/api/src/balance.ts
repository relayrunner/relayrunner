// A workspace's prepaid balance (docs/stripe.md). Money goes on it through a Checkout payment, and a
// credit is written only once Stripe confirms the payment: from the webhook, or from the return page
// when the webhook is late. Both write through creditTopUp, keyed by the PaymentIntent id, so a
// redelivered webhook or a race between the two credits once. Money comes off it as receipts for
// partner runners (src/receipts.ts). The balance is the credits minus the receipts, read when needed.
import {
  confirmTopUp,
  readTopUpSession,
  type Stripe,
  type TopUpRefusal,
} from "@relayrunner/billing";
import type { Balance, BalanceTopUp } from "@relayrunner/api-types";
import { desc, eq, sql } from "drizzle-orm";
import { schema, type Db } from "./db/index.ts";
import { stripeCustomerId } from "./stripe-customer.ts";
import { log } from "./log.ts";

const table = schema.balanceCredit;

/** Micros in a US cent. */
const MICROS_PER_CENT = 10_000;

/**
 * The workspace's balance, in millionths of a US dollar: its credits minus its receipts. Below zero
 * when a charge came to more than was left, since nothing holds money for a running job yet.
 */
export async function balanceMicros(db: Db, workspaceId: string): Promise<number> {
  const receipt = schema.receipt;
  const [[credits], [charges]] = await Promise.all([
    db
      .select({ total: sql<number>`coalesce(sum(${table.amountMicros}), 0)` })
      .from(table)
      .where(eq(table.workspaceId, workspaceId)),
    db
      .select({ total: sql<number>`coalesce(sum(${receipt.amountMicros}), 0)` })
      .from(receipt)
      .where(eq(receipt.workspaceId, workspaceId)),
  ]);
  return (credits?.total ?? 0) - (charges?.total ?? 0);
}

/** The workspace's top-ups, newest first. */
export async function topUps(db: Db, workspaceId: string, limit = 100): Promise<BalanceTopUp[]> {
  const rows = await db
    .select({
      id: table.id,
      amountMicros: table.amountMicros,
      createdAt: table.createdAt,
      name: schema.user.name,
      image: schema.user.image,
    })
    .from(table)
    .leftJoin(schema.user, eq(schema.user.id, table.createdBy))
    .where(eq(table.workspaceId, workspaceId))
    .orderBy(desc(table.createdAt))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    amountMicros: row.amountMicros,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.name === null ? null : { name: row.name, image: row.image },
  }));
}

export async function readBalance(
  db: Db,
  workspaceId: string,
): Promise<Omit<Balance, "minTopUpUsd" | "maxTopUpUsd">> {
  const [balance, list] = await Promise.all([
    balanceMicros(db, workspaceId),
    topUps(db, workspaceId),
  ]);
  return { balanceMicros: balance, topUps: list };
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

  const [workspace] = await db
    .select({ accountId: schema.githubInstallation.accountId })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  // The workspace went away between paying and the credit: Stripe keeps the payment, and the
  // webhook's retries stop once it's acknowledged. An operator refunds it from Stripe.
  if (!workspace) {
    log.error("balance.top_up_no_workspace", "a paid top-up's workspace is gone", {
      sessionId,
      workspaceId,
    });
    return { refused: "mismatch" };
  }

  const createdBy = confirmed.userId ? await existingUser(db, confirmed.userId) : null;
  const inserted = await db
    .insert(table)
    .values({
      id: crypto.randomUUID(),
      workspaceId,
      githubAccountId: workspace.accountId,
      amountMicros: confirmed.amountCents * MICROS_PER_CENT,
      source: "stripe",
      idempotencyKey: confirmed.paymentIntentId,
      stripePaymentIntentId: confirmed.paymentIntentId,
      stripeCheckoutSessionId: confirmed.sessionId,
      stripeCustomerId: confirmed.customerId,
      createdBy,
      createdAt: new Date(),
    })
    .onConflictDoNothing({ target: table.idempotencyKey })
    .returning({ id: table.id });
  const credited = inserted.length > 0;
  if (credited)
    log.info("balance.credited", "a top-up was credited", {
      workspaceId,
      paymentIntentId: confirmed.paymentIntentId,
      amountCents: confirmed.amountCents,
    });
  return { credited };
}

// The user who started the top-up, if they still have an account: a deleted one leaves the credit
// without an author rather than failing the foreign key.
async function existingUser(db: Db, userId: string): Promise<string | null> {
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

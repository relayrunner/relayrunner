// Auto top-up (docs/stripe.md): an owner or admin saves a card and sets a threshold and an amount,
// and when the workspace's spendable balance (credits minus receipts minus active holds) falls
// below the threshold, the card is charged off-session for the amount. ProviderRunner asks for a
// check after it places or can't place a hold, the only thing that lowers the spendable balance;
// the hourly cron is the backstop. Only one refill runs at a time per workspace (chargingAttemptId), the credit is keyed
// by the PaymentIntent id like a Checkout top-up's, and a declined card or a bank that asks the
// cardholder to authenticate turns auto top-up off and emails the workspace's owners and admins.
import {
  AUTO_TOP_UP_DEFAULT_AMOUNT_CENTS,
  AUTO_TOP_UP_DEFAULT_THRESHOLD_CENTS,
  AUTO_TOP_UP_MAX_THRESHOLD_CENTS,
  AUTO_TOP_UP_MONTHLY_MAX_CENTS,
  cardFailure,
  chargeSavedCard,
  confirmAutoTopUp,
  confirmSavedCard,
  detachCard,
  findAttemptIntent,
  readPaymentIntent,
  readSaveCardSession,
  type CardFailure,
  type Stripe,
  stripeClient,
} from "@relayrunner/billing";
import type { AutoTopUp } from "@relayrunner/api-types";
import { and, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { createDb, schema, type Db } from "./db/index.ts";
import type { Env } from "./env.ts";
import { existingUser, writeCredit } from "./balance.ts";
import { sendEmail } from "./email.ts";
import { spendableMicros } from "./holds.ts";
import { log } from "./log.ts";
import { stripeCustomerId } from "./stripe-customer.ts";

const table = schema.autoTopUp;

/** Micros in a US cent. */
const MICROS_PER_CENT = 10_000;
/** How long one refill holds the workspace's lock: past any charge, short enough to recover. */
export const CHARGE_LOCK_MS = 10 * 60_000;

type Row = typeof table.$inferSelect;

async function readRow(db: Db, workspaceId: string): Promise<Row | null> {
  const [row] = await db.select().from(table).where(eq(table.workspaceId, workspaceId)).limit(1);
  return row ?? null;
}

const monthStart = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

/** What auto top-up charged the workspace this UTC month, in cents. */
async function monthCents(db: Db, workspaceId: string, now: Date): Promise<number> {
  const credit = schema.balanceCredit;
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${credit.amountMicros}), 0)` })
    .from(credit)
    .where(
      and(
        eq(credit.workspaceId, workspaceId),
        eq(credit.source, "auto_top_up"),
        gte(credit.createdAt, new Date(monthStart(now))),
      ),
    );
  return Math.round((row?.total ?? 0) / MICROS_PER_CENT);
}

/** The workspace's auto top-up as the dashboard shows it; defaults when nothing is saved. */
export async function readAutoTopUp(
  db: Db,
  workspaceId: string,
  now = new Date(),
): Promise<AutoTopUp> {
  const [row, month] = await Promise.all([
    readRow(db, workspaceId),
    monthCents(db, workspaceId, now),
  ]);
  return {
    enabled: row?.enabled ?? false,
    thresholdUsd: (row?.thresholdCents ?? AUTO_TOP_UP_DEFAULT_THRESHOLD_CENTS) / 100,
    amountUsd: (row?.amountCents ?? AUTO_TOP_UP_DEFAULT_AMOUNT_CENTS) / 100,
    maxThresholdUsd: AUTO_TOP_UP_MAX_THRESHOLD_CENTS / 100,
    card:
      row?.paymentMethodId && row.cardLast4
        ? {
            brand: row.cardBrand ?? "card",
            last4: row.cardLast4,
            expMonth: row.cardExpMonth ?? 0,
            expYear: row.cardExpYear ?? 0,
          }
        : null,
    failure:
      row?.failure && row.failedAt
        ? {
            kind: row.failure,
            message: row.failureMessage ?? "",
            at: row.failedAt.toISOString(),
          }
        : null,
    monthUsd: month / 100,
    monthMaxUsd: AUTO_TOP_UP_MONTHLY_MAX_CENTS / 100,
  };
}

/**
 * Saves the settings. Turning it on needs a saved card (AUTO_TOP_UP_NO_CARD from the route) and
 * clears the last failure. Callers check the amounts with checkAutoTopUpSettings first.
 */
export async function saveAutoTopUpSettings(
  db: Db,
  workspaceId: string,
  settings: { enabled: boolean; thresholdCents: number; amountCents: number },
  userId: string,
): Promise<{ saved: true } | { saved: false; reason: "no_card" }> {
  const row = await readRow(db, workspaceId);
  if (settings.enabled && !row?.paymentMethodId) return { saved: false, reason: "no_card" };
  const now = new Date();
  const values = {
    enabled: settings.enabled,
    thresholdCents: settings.thresholdCents,
    amountCents: settings.amountCents,
    updatedBy: userId,
    updatedAt: now,
    // Turning it on again is the owner saying the card is fine now.
    ...(settings.enabled && { failure: null, failureMessage: null, failedAt: null }),
  };
  await db
    .insert(table)
    .values({ workspaceId, ...values })
    .onConflictDoUpdate({ target: table.workspaceId, set: values });
  return { saved: true };
}

export type SaveCardResult =
  | { saved: true; replaced: string | null }
  | { refused: "not_save_card" | "incomplete" | "mismatch" };

/**
 * Reads a setup Checkout Session from Stripe and, when it saved a card for `workspaceId` on the
 * workspace's own customer, keeps it as the card refills charge. Saving a card turns auto top-up
 * on with the settings so far, since that's what the owner set out to do. Answers the card it
 * replaced, which the caller detaches.
 */
export async function recordSavedCard(
  stripe: Stripe,
  db: Db,
  sessionId: string,
  workspaceId: string,
): Promise<SaveCardResult> {
  const session = await readSaveCardSession(stripe, sessionId);
  const card = confirmSavedCard(session, {
    workspaceId,
    customerId: await stripeCustomerId(db, workspaceId),
  });
  if ("refused" in card) {
    if (card.refused === "mismatch")
      log.error("auto_top_up.card_mismatch", "a saved card doesn't match its workspace", {
        sessionId,
        workspaceId,
      });
    return card;
  }
  const row = await readRow(db, workspaceId);
  // The same card again (a redelivered webhook, or the return page racing it): nothing to do.
  if (row?.paymentMethodId === card.paymentMethodId) return { saved: true, replaced: null };
  const updatedBy = card.userId ? await existingUser(db, card.userId) : null;
  const values = {
    enabled: true,
    paymentMethodId: card.paymentMethodId,
    cardBrand: card.brand,
    cardLast4: card.last4,
    cardExpMonth: card.expMonth,
    cardExpYear: card.expYear,
    failure: null,
    failureMessage: null,
    failedAt: null,
    updatedBy,
    updatedAt: new Date(),
  };
  await db
    .insert(table)
    .values({
      workspaceId,
      thresholdCents: AUTO_TOP_UP_DEFAULT_THRESHOLD_CENTS,
      amountCents: AUTO_TOP_UP_DEFAULT_AMOUNT_CENTS,
      ...values,
    })
    .onConflictDoUpdate({ target: table.workspaceId, set: values });
  log.info("auto_top_up.card_saved", "a card was saved for auto top-up", { workspaceId });
  return { saved: true, replaced: row?.paymentMethodId ?? null };
}

/** Forgets the saved card and turns auto top-up off. Answers the card's id, to detach. */
export async function removeSavedCard(db: Db, workspaceId: string, userId: string) {
  const row = await readRow(db, workspaceId);
  if (!row?.paymentMethodId) return null;
  await db
    .update(table)
    .set({
      enabled: false,
      paymentMethodId: null,
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
      updatedBy: userId,
      updatedAt: new Date(),
    })
    .where(eq(table.workspaceId, workspaceId));
  return row.paymentMethodId;
}

export type AutoTopUpOutcome =
  | "off"
  | "above_threshold"
  | "month_max"
  | "busy"
  | "credited"
  | "pending"
  | "failed"
  | "error";

/**
 * Refills the workspace's balance when auto top-up is on and the spendable balance is below its
 * threshold. Safe to call as often as anything changes the balance: it does nothing unless a
 * refill is due, and only one runs at a time. A refill whose outcome was never seen (the Worker
 * died, or Stripe's answer never came) is settled from Stripe before anything is charged again.
 */
export async function runAutoTopUp(
  env: Env,
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<AutoTopUpOutcome> {
  const first = await readRow(db, workspaceId);
  if (first?.chargingAttemptId) {
    if (first.chargingUntil && first.chargingUntil.getTime() > now) return "busy";
    return settleAttempt(env, db, first, now);
  }
  if (!first?.enabled || !first.paymentMethodId) return "off";
  if (await aboveThreshold(db, first)) return "above_threshold";
  if (await overMonthMax(db, first, now)) return "month_max";
  const customerId = await stripeCustomerId(db, workspaceId);
  if (!customerId) return "off";

  // Take the lock: only one refill in flight, however many jobs end together.
  const attemptId = crypto.randomUUID();
  const locked = await db
    .update(table)
    .set({
      chargingUntil: new Date(now + CHARGE_LOCK_MS),
      chargingAttemptId: attemptId,
      chargingStartedAt: new Date(now),
    })
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.enabled, true),
        eq(table.paymentMethodId, first.paymentMethodId),
        isNull(table.chargingAttemptId),
        or(isNull(table.chargingUntil), lt(table.chargingUntil, new Date(now))),
      ),
    )
    .returning();
  const row = locked[0];
  if (!row?.paymentMethodId) return "busy";
  // Another refill may have landed, or the settings changed, between the first read and the lock.
  if ((await aboveThreshold(db, row)) || (await overMonthMax(db, row, now))) {
    await release(db, workspaceId, attemptId);
    return "above_threshold";
  }

  const stripe = await stripeClient(env);
  let intent: Stripe.PaymentIntent;
  try {
    intent = await chargeSavedCard(stripe, {
      customerId,
      paymentMethodId: row.paymentMethodId,
      workspaceId,
      amountCents: row.amountCents,
      attemptId,
    });
  } catch (error) {
    const failure = cardFailure(error);
    if (!failure) {
      // Says nothing about the card, and the charge may even have gone through: keep the attempt.
      // The webhook credits a payment that did; otherwise, once the lock passes, the next check
      // looks the attempt up on Stripe before charging again.
      log.error("auto_top_up.charge_error", "couldn't charge the saved card", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }
    await recordFailure(env, db, workspaceId, attemptId, failure, new Date(now));
    return "failed";
  }
  return finishAttempt(env, db, workspaceId, attemptId, intent, now);
}

/** Whether the spendable balance is already at or above the threshold. */
async function aboveThreshold(db: Db, row: Row) {
  return (await spendableMicros(db, row.workspaceId)) >= row.thresholdCents * MICROS_PER_CENT;
}

/** Whether one more refill would pass this month's most. */
async function overMonthMax(db: Db, row: Row, now: number) {
  const month = await monthCents(db, row.workspaceId, new Date(now));
  if (month + row.amountCents <= AUTO_TOP_UP_MONTHLY_MAX_CENTS) return false;
  log.warn("auto_top_up.month_max", "auto top-up reached this month's most", {
    workspaceId: row.workspaceId,
    monthCents: month,
  });
  return true;
}

/** Acts on an attempt's PaymentIntent: credits it, waits on it, or records why it failed. */
async function finishAttempt(
  env: Env,
  db: Db,
  workspaceId: string,
  attemptId: string,
  intent: Stripe.PaymentIntent,
  now: number,
): Promise<AutoTopUpOutcome> {
  if (intent.status === "succeeded") {
    const credited = await creditIntent(db, intent, workspaceId);
    await release(db, workspaceId, attemptId);
    return credited ? "credited" : "error";
  }
  if (intent.status === "requires_action" || intent.status === "requires_payment_method") {
    await recordFailure(
      env,
      db,
      workspaceId,
      attemptId,
      intent.status === "requires_action"
        ? { kind: "action_required", message: "Your bank asked you to confirm this payment." }
        : {
            kind: "declined",
            message: intent.last_payment_error?.message || "Your card was declined.",
          },
      new Date(now),
    );
    return "failed";
  }
  if (intent.status === "canceled") {
    await release(db, workspaceId, attemptId);
    return "error";
  }
  // Still processing: the attempt stays, so nothing charges again until it's settled.
  log.info("auto_top_up.pending", "an auto top-up is waiting on Stripe", {
    workspaceId,
    paymentIntentId: intent.id,
    status: intent.status,
  });
  return "pending";
}

/**
 * An attempt whose lock passed without an outcome: takes the lock back, finds the attempt's
 * PaymentIntent on Stripe and settles it. Only an attempt that never created a PaymentIntent is
 * dropped, and then a fresh check runs.
 */
async function settleAttempt(env: Env, db: Db, row: Row, now: number): Promise<AutoTopUpOutcome> {
  const { workspaceId } = row;
  const attemptId = row.chargingAttemptId!;
  const taken = await db
    .update(table)
    .set({ chargingUntil: new Date(now + CHARGE_LOCK_MS) })
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.chargingAttemptId, attemptId),
        or(isNull(table.chargingUntil), lt(table.chargingUntil, new Date(now))),
      ),
    )
    .returning({ workspaceId: table.workspaceId });
  if (!taken.length) return "busy";

  const customerId = await stripeCustomerId(db, workspaceId);
  let intent: Stripe.PaymentIntent | null = null;
  if (customerId) {
    try {
      intent = await findAttemptIntent(await stripeClient(env), {
        customerId,
        attemptId,
        since: row.chargingStartedAt ?? new Date(now - CHARGE_LOCK_MS * 2),
      });
    } catch (error) {
      // Stripe can't say: keep the attempt and look again once the lock passes.
      log.error("auto_top_up.settle_error", "couldn't look up an auto top-up on Stripe", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }
  }
  if (intent) return finishAttempt(env, db, workspaceId, attemptId, intent, now);
  log.info("auto_top_up.attempt_dropped", "an auto top-up attempt never reached Stripe", {
    workspaceId,
  });
  await release(db, workspaceId, attemptId);
  return runAutoTopUp(env, db, workspaceId, now);
}

/** Frees the lock, only if this attempt still holds it. */
async function release(db: Db, workspaceId: string, attemptId: string) {
  await db
    .update(table)
    .set({ chargingUntil: null, chargingAttemptId: null, chargingStartedAt: null })
    .where(and(eq(table.workspaceId, workspaceId), eq(table.chargingAttemptId, attemptId)));
}

async function creditIntent(db: Db, intent: Stripe.PaymentIntent, workspaceId: string) {
  const confirmed = confirmAutoTopUp(intent, {
    workspaceId,
    customerId: await stripeCustomerId(db, workspaceId),
  });
  if ("refused" in confirmed) {
    if (confirmed.refused === "mismatch")
      log.error("auto_top_up.mismatch", "an auto top-up doesn't match its workspace or payment", {
        workspaceId,
        paymentIntentId: intent.id,
      });
    return false;
  }
  const credited = await writeCredit(db, {
    workspaceId,
    amountCents: confirmed.amountCents,
    source: "auto_top_up",
    paymentIntentId: confirmed.paymentIntentId,
    checkoutSessionId: null,
    customerId: confirmed.customerId,
    createdBy: null,
  });
  return credited !== null;
}

/**
 * The webhook's part: a PaymentIntent that succeeded after the charge call returned, or whose
 * answer the Worker never saw. Re-reads it from Stripe and credits it once. Anything that isn't an
 * auto top-up is left alone.
 */
export async function onAutoTopUpIntent(
  stripe: Stripe,
  db: Db,
  event: Stripe.PaymentIntent,
): Promise<void> {
  const workspaceId = event.metadata?.workspace_id;
  if (event.metadata?.purpose !== "auto_top_up" || !workspaceId) return;
  const intent = await readPaymentIntent(stripe, event.id);
  if (!(await creditIntent(db, intent, workspaceId))) return;
  // Frees the lock only for the attempt that made this payment, never a later refill's.
  const attemptId = intent.metadata?.attempt_id;
  if (attemptId) await release(db, workspaceId, attemptId);
}

/**
 * The webhook's part: a finished setup Checkout. Keeps the card when it was saved for auto top-up
 * on the workspace its metadata names, and detaches the one it replaced.
 */
export async function onSaveCardSession(
  stripe: Stripe,
  db: Db,
  session: Stripe.Checkout.Session,
): Promise<void> {
  const workspaceId = session.metadata?.workspace_id;
  if (session.metadata?.purpose !== "auto_top_up_card" || !workspaceId) return;
  const result = await recordSavedCard(stripe, db, session.id, workspaceId);
  if ("saved" in result && result.replaced)
    await detachCard(stripe, result.replaced).catch(() => undefined);
}

// Turns auto top-up off, keeps why, and tells the workspace's owners and admins.
async function recordFailure(
  env: Env,
  db: Db,
  workspaceId: string,
  attemptId: string,
  failure: CardFailure,
  at: Date,
): Promise<void> {
  const mine = await db
    .update(table)
    .set({
      enabled: false,
      chargingUntil: null,
      chargingAttemptId: null,
      chargingStartedAt: null,
      failure: failure.kind,
      failureMessage: failure.message,
      failedAt: at,
    })
    .where(and(eq(table.workspaceId, workspaceId), eq(table.chargingAttemptId, attemptId)))
    .returning({ workspaceId: table.workspaceId });
  if (!mine.length) return;
  log.warn("auto_top_up.failed", "auto top-up couldn't charge the saved card", {
    workspaceId,
    kind: failure.kind,
  });
  const [workspace] = await db
    .select({ name: schema.workspace.name, slug: schema.workspace.slug })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!workspace) return;
  const managers = await db
    .select({ email: schema.user.email })
    .from(schema.workspaceMember)
    .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId))
    .where(
      and(
        eq(schema.workspaceMember.workspaceId, workspaceId),
        inArray(schema.workspaceMember.role, ["owner", "admin"]),
      ),
    );
  await Promise.all(
    managers.map(({ email }) =>
      sendEmail(env, {
        to: email,
        template: "auto-top-up-failed",
        context: {
          workspace: workspace.name,
          slug: workspace.slug,
          kind: failure.kind,
          message: failure.message,
        },
      }),
    ),
  );
}

/**
 * Asks for a refill check in the background: a check that fails only logs, so it never holds up
 * or fails what changed the balance. Without a waitUntil (no execution context) it does nothing,
 * and the hourly cron catches up.
 */
export function autoTopUpSoon(
  env: Env,
  waitUntil: ((promise: Promise<unknown>) => void) | null,
  workspaceId: string,
) {
  if (!waitUntil) return;
  waitUntil(
    runAutoTopUp(env, createDb(env.DB), workspaceId).catch((error: unknown) =>
      log.error("auto_top_up.check_failed", "couldn't check auto top-up", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
  );
}

/** The cron's backstop: checks every workspace with auto top-up on. */
export async function runAutoTopUps(env: Env, db: Db): Promise<void> {
  const rows = await db
    .select({ workspaceId: table.workspaceId })
    .from(table)
    .where(or(eq(table.enabled, true), isNotNull(table.chargingAttemptId)));
  for (const { workspaceId } of rows)
    await runAutoTopUp(env, db, workspaceId).catch((error: unknown) =>
      log.error("auto_top_up.check_failed", "couldn't check auto top-up", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
}

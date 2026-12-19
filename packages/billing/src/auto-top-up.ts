/**
 * Auto top-up: a card saved for later, and the off-session charge that refills a workspace's
 * balance when it runs low (docs/stripe.md). As with a Checkout top-up, a credit is only written
 * from the PaymentIntent as Stripe answers it now, never from an event's copy.
 */
import type Stripe from "stripe";
import { AppError } from "@relayrunner/errors";
import { TOP_UP_MAX_CENTS, TOP_UP_MIN_CENTS } from "./top-up.ts";

/** Marks a setup-mode Checkout Session that saves a card for auto top-up. */
export const SAVE_CARD_PURPOSE = "auto_top_up_card";
/** Marks an off-session PaymentIntent that refills a balance. */
export const AUTO_TOP_UP_PURPOSE = "auto_top_up";

/** The threshold and reload amount a workspace starts with, in US cents. */
export const AUTO_TOP_UP_DEFAULT_THRESHOLD_CENTS = 10_00;
export const AUTO_TOP_UP_DEFAULT_AMOUNT_CENTS = 25_00;
/** The highest threshold, in US cents. The lowest is zero: refill once nothing is left. */
export const AUTO_TOP_UP_MAX_THRESHOLD_CENTS = 1_000_00;
/** The most auto top-up charges in one UTC month, in US cents, so a runaway workflow stops. */
export const AUTO_TOP_UP_MONTHLY_MAX_CENTS = 1_000_00;

const CURRENCY = "usd";

/**
 * Throws AUTO_TOP_UP_SETTINGS unless the threshold is a whole number of dollars from $0 to $1,000
 * and the reload amount is one a manual top-up could be.
 */
export function checkAutoTopUpSettings(thresholdCents: number, amountCents: number) {
  const dollars = (cents: number) => Number.isInteger(cents) && cents % 100 === 0;
  if (
    !dollars(thresholdCents) ||
    thresholdCents < 0 ||
    thresholdCents > AUTO_TOP_UP_MAX_THRESHOLD_CENTS ||
    !dollars(amountCents) ||
    amountCents < TOP_UP_MIN_CENTS ||
    amountCents > TOP_UP_MAX_CENTS
  )
    throw new AppError("AUTO_TOP_UP_SETTINGS");
}

/**
 * A setup-mode Checkout page that saves a card on the customer for charges made without them
 * present. Answers its URL.
 */
export async function saveCardCheckoutUrl(
  stripe: Stripe,
  {
    customerId,
    workspaceId,
    userId,
    returnUrl,
  }: { customerId: string; workspaceId: string; userId: string; returnUrl: string },
): Promise<string> {
  const metadata = { purpose: SAVE_CARD_PURPOSE, workspace_id: workspaceId, user_id: userId };
  const session = await stripe.checkout.sessions.create({
    mode: "setup",
    customer: customerId,
    client_reference_id: workspaceId,
    currency: CURRENCY,
    // As for a top-up (top-up.ts): the balance is RelayRunner's own sale, cards only.
    managed_payments: { enabled: false },
    allowed_payment_method_types: ["card"],
    metadata,
    setup_intent_data: {
      metadata,
      description: "Card for RelayRunner balance auto top-up",
    },
    success_url: `${returnUrl}?setup_session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: returnUrl,
  });
  return session.url!;
}

/** Reads a setup Checkout Session from Stripe now, with its SetupIntent and card. */
export function readSaveCardSession(stripe: Stripe, sessionId: string) {
  return stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["setup_intent", "setup_intent.payment_method"],
  });
}

/** A saved card, as the dashboard shows it. */
export interface SavedCard {
  paymentMethodId: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  /** Who saved it, from the metadata; null when it's missing. */
  userId: string | null;
}

export type SaveCardRefusal = "not_save_card" | "incomplete" | "mismatch";

const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : (value?.id ?? null);

/**
 * Whether a setup Checkout Session, read fresh with its SetupIntent and payment method expanded,
 * saved a card for `expected.workspaceId` on that workspace's own customer. `expected.customerId`
 * comes from workspace_billing, never from Stripe.
 */
export function confirmSavedCard(
  session: Stripe.Checkout.Session,
  expected: { workspaceId: string; customerId: string | null },
): SavedCard | { refused: SaveCardRefusal } {
  if (session.mode !== "setup" || session.metadata?.purpose !== SAVE_CARD_PURPOSE)
    return { refused: "not_save_card" };
  const intent = session.setup_intent;
  if (session.status !== "complete" || !intent || typeof intent === "string")
    return { refused: "incomplete" };
  if (intent.status !== "succeeded") return { refused: "incomplete" };
  const method = intent.payment_method;
  if (!method || typeof method === "string" || !method.card) return { refused: "incomplete" };

  const agrees =
    expected.customerId !== null &&
    idOf(session.customer) === expected.customerId &&
    idOf(intent.customer) === expected.customerId &&
    idOf(method.customer) === expected.customerId &&
    session.metadata.workspace_id === expected.workspaceId &&
    intent.usage === "off_session";
  if (!agrees) return { refused: "mismatch" };

  return {
    paymentMethodId: method.id,
    brand: method.card.brand,
    last4: method.card.last4,
    expMonth: method.card.exp_month,
    expYear: method.card.exp_year,
    userId: session.metadata.user_id || null,
  };
}

/**
 * Charges the saved card `amountCents` without the customer present. `attemptId` keys the request,
 * so a retried call can't charge twice. Throws Stripe's error when the card is declined or needs
 * the customer to authenticate (cardFailure tells which).
 */
export function chargeSavedCard(
  stripe: Stripe,
  {
    customerId,
    paymentMethodId,
    workspaceId,
    amountCents,
    attemptId,
  }: {
    customerId: string;
    paymentMethodId: string;
    workspaceId: string;
    amountCents: number;
    attemptId: string;
  },
) {
  return stripe.paymentIntents.create(
    {
      amount: amountCents,
      currency: CURRENCY,
      customer: customerId,
      payment_method: paymentMethodId,
      allowed_payment_method_types: ["card"],
      off_session: true,
      confirm: true,
      description: "RelayRunner balance auto top-up",
      metadata: { purpose: AUTO_TOP_UP_PURPOSE, workspace_id: workspaceId, attempt_id: attemptId },
    },
    { idempotencyKey: `auto-top-up:${attemptId}` },
  );
}

/**
 * Finds the PaymentIntent one refill attempt created, by its metadata attempt_id, among the
 * customer's PaymentIntents created since the attempt began. Null when the attempt never created
 * one.
 */
export async function findAttemptIntent(
  stripe: Stripe,
  { customerId, attemptId, since }: { customerId: string; attemptId: string; since: Date },
): Promise<Stripe.PaymentIntent | null> {
  const page = stripe.paymentIntents.list({
    customer: customerId,
    // A minute of slack for clocks.
    created: { gte: Math.floor(since.getTime() / 1000) - 60 },
    limit: 100,
  });
  for await (const intent of page) if (intent.metadata?.attempt_id === attemptId) return intent;
  return null;
}

/** Reads a PaymentIntent from Stripe now. */
export function readPaymentIntent(stripe: Stripe, id: string) {
  return stripe.paymentIntents.retrieve(id);
}

/** Detaches a saved card from its customer, so it can't be charged again. */
export async function detachCard(stripe: Stripe, paymentMethodId: string) {
  await stripe.paymentMethods.detach(paymentMethodId);
}

/** A paid auto top-up that may be credited. */
export interface ConfirmedAutoTopUp {
  workspaceId: string;
  customerId: string;
  paymentIntentId: string;
  amountCents: number;
}

export type AutoTopUpRefusal = "not_auto_top_up" | "unpaid" | "mismatch";

/**
 * Whether a PaymentIntent, read fresh from Stripe, is a paid auto top-up for `expected.workspaceId`
 * on that workspace's own customer.
 */
export function confirmAutoTopUp(
  intent: Stripe.PaymentIntent,
  expected: { workspaceId: string; customerId: string | null },
): ConfirmedAutoTopUp | { refused: AutoTopUpRefusal } {
  if (intent.metadata?.purpose !== AUTO_TOP_UP_PURPOSE) return { refused: "not_auto_top_up" };
  if (intent.status !== "succeeded") return { refused: "unpaid" };
  const amount = intent.amount_received;
  const agrees =
    expected.customerId !== null &&
    idOf(intent.customer) === expected.customerId &&
    intent.metadata.workspace_id === expected.workspaceId &&
    intent.currency === CURRENCY &&
    amount === intent.amount &&
    amount >= TOP_UP_MIN_CENTS &&
    amount <= TOP_UP_MAX_CENTS;
  if (!agrees) return { refused: "mismatch" };
  return {
    workspaceId: expected.workspaceId,
    customerId: expected.customerId!,
    paymentIntentId: intent.id,
    amountCents: amount,
  };
}

/** Why a charge on a saved card didn't go through, in words for the owner. */
export interface CardFailure {
  /** `action_required`: the bank wants the cardholder to authenticate (3D Secure). */
  kind: "declined" | "action_required";
  message: string;
}

/**
 * What a failed chargeSavedCard means for the card: a decline or a request to authenticate, or
 * null for anything else (a network error, Stripe being down), which says nothing about the card.
 */
export function cardFailure(error: unknown): CardFailure | null {
  if (!error || typeof error !== "object") return null;
  const { type, code, message } = error as { type?: string; code?: string; message?: string };
  if (type !== "StripeCardError" && code !== "authentication_required") return null;
  if (code === "authentication_required")
    return {
      kind: "action_required",
      message: "Your bank asked you to confirm this payment.",
    };
  return { kind: "declined", message: message || "Your card was declined." };
}

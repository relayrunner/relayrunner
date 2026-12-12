/**
 * Putting money on a workspace's balance: a one-time Checkout payment, and the checks that decide
 * whether a finished payment may become a credit (docs/stripe.md).
 *
 * A redirect back from Checkout proves nothing, so a credit is only written from the Checkout
 * Session and its PaymentIntent as Stripe answers them now, never from an event's copy or a URL.
 */
import type Stripe from "stripe";
import { AppError } from "@relayrunner/errors";

/** The smallest and largest top-up, in US cents. */
export const TOP_UP_MIN_CENTS = 10_00;
export const TOP_UP_MAX_CENTS = 500_00;

/** Marks a Checkout Session and its PaymentIntent as a balance top-up, apart from a plan checkout. */
export const TOP_UP_PURPOSE = "balance_top_up";

/** The only currency a balance holds. */
const CURRENCY = "usd";

/** Throws BALANCE_TOP_UP_AMOUNT unless `cents` is a whole number of dollars in range. */
export function checkTopUpAmount(cents: number) {
  if (
    !Number.isInteger(cents) ||
    cents % 100 !== 0 ||
    cents < TOP_UP_MIN_CENTS ||
    cents > TOP_UP_MAX_CENTS
  )
    throw new AppError("BALANCE_TOP_UP_AMOUNT");
}

/**
 * A Checkout page that charges the customer's card `amountCents` once. The workspace and the user
 * who started it go in the session's and the PaymentIntent's metadata. Answers its URL.
 */
export async function topUpCheckoutUrl(
  stripe: Stripe,
  {
    customerId,
    workspaceId,
    userId,
    amountCents,
    returnUrl,
  }: {
    customerId: string;
    workspaceId: string;
    userId: string;
    amountCents: number;
    returnUrl: string;
  },
): Promise<string> {
  checkTopUpAmount(amountCents);
  const metadata = { purpose: TOP_UP_PURPOSE, workspace_id: workspaceId, user_id: userId };
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer: customerId,
    client_reference_id: workspaceId,
    // The account turns on Managed Payments (Stripe as merchant of record) by default. It covers
    // digital products sold directly to customers, not a prepaid balance spent on partners'
    // compute, and it refuses the card-only filter below. So a top-up is RelayRunner's own sale.
    managed_payments: { enabled: false },
    allowed_payment_method_types: ["card"],
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: CURRENCY,
          unit_amount: amountCents,
          product_data: { name: "RelayRunner balance" },
        },
      },
    ],
    metadata,
    payment_intent_data: { metadata },
    // Stripe fills in the session id, so the return page can ask for it to be checked.
    success_url: `${returnUrl}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: returnUrl,
  });
  // Hosted Checkout sessions always have a URL.
  return session.url!;
}

/** Reads a Checkout Session from Stripe now, with its PaymentIntent. */
export function readTopUpSession(stripe: Stripe, sessionId: string) {
  return stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent"] });
}

/** A paid top-up that may be credited. */
export interface ConfirmedTopUp {
  workspaceId: string;
  customerId: string;
  paymentIntentId: string;
  sessionId: string;
  amountCents: number;
  /** Who started the top-up, from the metadata; null when it's missing. */
  userId: string | null;
}

/**
 * Why a session isn't credited:
 * - `not_top_up`: a plan checkout, or anything else that isn't a top-up.
 * - `unpaid`: a top-up Stripe hasn't confirmed yet.
 * - `mismatch`: a top-up whose customer, workspace, currency or amount doesn't agree. It's never
 *   credited, and the caller logs it.
 */
export type TopUpRefusal = "not_top_up" | "unpaid" | "mismatch";

const idOf = (value: string | { id: string } | null) =>
  typeof value === "string" ? value : (value?.id ?? null);

/**
 * Whether a Checkout Session, read fresh from Stripe with its PaymentIntent expanded, is a paid
 * top-up for `expected.workspaceId` on that workspace's own Stripe customer. `expected.customerId`
 * comes from workspace_billing, never from Stripe.
 */
export function confirmTopUp(
  session: Stripe.Checkout.Session,
  expected: { workspaceId: string; customerId: string | null },
): ConfirmedTopUp | { refused: TopUpRefusal } {
  if (session.mode !== "payment" || session.metadata?.purpose !== TOP_UP_PURPOSE)
    return { refused: "not_top_up" };
  const intent = session.payment_intent;
  if (session.payment_status !== "paid" || !intent || typeof intent === "string")
    return { refused: "unpaid" };
  if (intent.status !== "succeeded") return { refused: "unpaid" };

  const customerId = idOf(session.customer);
  const amount = intent.amount_received;
  const agrees =
    expected.customerId !== null &&
    customerId === expected.customerId &&
    idOf(intent.customer) === expected.customerId &&
    session.metadata.workspace_id === expected.workspaceId &&
    intent.metadata.workspace_id === expected.workspaceId &&
    intent.metadata.purpose === TOP_UP_PURPOSE &&
    session.currency === CURRENCY &&
    intent.currency === CURRENCY &&
    amount === intent.amount &&
    amount === session.amount_total &&
    amount >= TOP_UP_MIN_CENTS &&
    amount <= TOP_UP_MAX_CENTS;
  if (!agrees) return { refused: "mismatch" };

  return {
    workspaceId: expected.workspaceId,
    customerId: expected.customerId!,
    paymentIntentId: intent.id,
    sessionId: session.id,
    amountCents: amount,
    userId: session.metadata.user_id || null,
  };
}

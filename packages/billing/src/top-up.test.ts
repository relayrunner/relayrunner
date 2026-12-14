import { describe, expect, test } from "vitest";
import type Stripe from "stripe";
import { checkTopUpAmount, confirmTopUp } from "./top-up.ts";

const expected = { workspaceId: "ws_1", customerId: "cus_1" };

/** A paid top-up session as Stripe answers it, with its PaymentIntent expanded. */
function session(
  change: { session?: Record<string, unknown>; intent?: Record<string, unknown> } = {},
) {
  const metadata = { purpose: "balance_top_up", workspace_id: "ws_1", user_id: "user_1" };
  return {
    id: "cs_1",
    mode: "payment",
    customer: "cus_1",
    currency: "usd",
    amount_total: 2500,
    payment_status: "paid",
    metadata,
    payment_intent: {
      id: "pi_1",
      status: "succeeded",
      customer: "cus_1",
      currency: "usd",
      amount: 2500,
      amount_received: 2500,
      metadata,
      ...change.intent,
    },
    ...change.session,
  } as unknown as Stripe.Checkout.Session;
}

describe("confirmTopUp", () => {
  test("a paid top-up on the workspace's customer is confirmed", () => {
    expect(confirmTopUp(session(), expected)).toEqual({
      workspaceId: "ws_1",
      customerId: "cus_1",
      paymentIntentId: "pi_1",
      sessionId: "cs_1",
      amountCents: 2500,
      userId: "user_1",
    });
  });

  test("leaves plan checkouts and other payments alone", () => {
    expect(confirmTopUp(session({ session: { mode: "subscription" } }), expected)).toEqual({
      refused: "not_top_up",
    });
    expect(confirmTopUp(session({ session: { metadata: {} } }), expected)).toEqual({
      refused: "not_top_up",
    });
  });

  test("waits for a payment Stripe hasn't confirmed", () => {
    for (const change of [
      { session: { payment_status: "unpaid" } },
      { intent: { status: "processing" } },
      { session: { payment_intent: "pi_1" } },
      { session: { payment_intent: null } },
    ])
      expect(confirmTopUp(session(change), expected)).toEqual({ refused: "unpaid" });
  });

  test.each([
    ["another customer on the session", { session: { customer: "cus_other" } }],
    ["another customer on the payment", { intent: { customer: "cus_other" } }],
    [
      "another workspace on the session",
      {
        session: {
          metadata: { purpose: "balance_top_up", workspace_id: "ws_other", user_id: "user_1" },
        },
      },
    ],
    [
      "another workspace on the payment",
      { intent: { metadata: { purpose: "balance_top_up", workspace_id: "ws_other" } } },
    ],
    ["a payment that isn't a top-up", { intent: { metadata: { workspace_id: "ws_1" } } }],
    ["another currency on the session", { session: { currency: "eur" } }],
    ["another currency on the payment", { intent: { currency: "eur" } }],
    ["less received than charged", { intent: { amount_received: 1000 } }],
    ["a session total that differs", { session: { amount_total: 5000 } }],
    [
      "an amount over the limit",
      { session: { amount_total: 60000 }, intent: { amount: 60000, amount_received: 60000 } },
    ],
    [
      "an amount under the limit",
      { session: { amount_total: 50 }, intent: { amount: 50, amount_received: 50 } },
    ],
  ])("refuses %s", (_, change) => {
    expect(confirmTopUp(session(change), expected)).toEqual({ refused: "mismatch" });
  });

  test("refuses a workspace with no customer of its own", () => {
    expect(confirmTopUp(session(), { workspaceId: "ws_1", customerId: null })).toEqual({
      refused: "mismatch",
    });
  });
});

describe("checkTopUpAmount", () => {
  test("takes whole dollars from $1 to $500", () => {
    for (const cents of [100, 1000, 2500, 50000])
      expect(() => checkTopUpAmount(cents)).not.toThrow();
    for (const cents of [99, 50, 0, 50100, 1050, 10.5, Number.NaN])
      expect(() => checkTopUpAmount(cents)).toThrow(
        expect.objectContaining({ code: "BALANCE_TOP_UP_AMOUNT" }),
      );
  });
});

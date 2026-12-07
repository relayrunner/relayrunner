import { Hono } from "hono";
import { handleStripeEvent, verifyStripeEvent } from "@relayrunner/billing";
import type { AppEnv } from "../app.ts";
import { stripeEventStore } from "../stripe-event-store.ts";
import { createDb } from "../db/index.ts";
import { log } from "../log.ts";

// Stripe's webhook endpoint (docs/stripe.md). Public: the signature is the authentication, so this
// runs before sessions are attached and reads the raw body exactly as Stripe signed it.
export const stripeRoutes = new Hono<AppEnv>().post("/webhook", async (c) => {
  const event = await verifyStripeEvent(
    c.env,
    await c.req.text(),
    c.req.header("stripe-signature"),
    log,
  );
  const result = await handleStripeEvent(event, {
    store: stripeEventStore(createDb(c.env.DB)),
    log,
  });
  return c.json({ received: true, duplicate: result === "duplicate" });
});

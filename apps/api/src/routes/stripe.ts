import { Hono } from "hono";
import { handleStripeEvent, verifyStripeEvent } from "@relayrunner/billing";
import type { AppEnv } from "../app.ts";
import { stripeHandlers } from "../billing.ts";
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
  const db = createDb(c.env.DB);
  const result = await handleStripeEvent(event, {
    store: stripeEventStore(db),
    log,
    handlers: stripeHandlers(c.env, db),
  });
  return c.json({ received: true, duplicate: result === "duplicate" });
});

/**
 * Operator check that Stripe is wired up (docs/stripe.md): which mode the key is in, whether the
 * key works, whether the webhook secret is set, and the latest events the webhook recorded.
 */
import { desc } from "drizzle-orm";
import { Hono } from "hono";
import { stripeStatus, type StripeStatus } from "@relayrunner/billing";
import type { AppEnv } from "../app.ts";
import { createDb, schema } from "../db/index.ts";

export interface AdminStripeStatus extends StripeStatus {
  recentEvents: {
    id: string;
    type: string;
    livemode: boolean;
    receivedAt: number;
    processed: boolean;
    error: string | null;
  }[];
}

export const adminStripeRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const [status, events] = await Promise.all([
    stripeStatus(c.env),
    createDb(c.env.DB)
      .select()
      .from(schema.stripeEvent)
      .orderBy(desc(schema.stripeEvent.receivedAt))
      .limit(20),
  ]);
  return c.json({
    ...status,
    recentEvents: events.map((event) => ({
      id: event.id,
      type: event.type,
      livemode: event.livemode,
      receivedAt: event.receivedAt.getTime(),
      processed: event.processedAt !== null,
      error: event.error,
    })),
  } satisfies AdminStripeStatus);
});

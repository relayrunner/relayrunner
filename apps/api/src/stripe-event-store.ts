/**
 * What the API hands @relayrunner/billing (docs/stripe.md): the `stripe_event` table as its event
 * store. The package keeps the Stripe logic; D1 and bindings stay here.
 */
import { eq } from "drizzle-orm";
import type { StripeEventStore } from "@relayrunner/billing";
import { type Db, schema } from "./db/index.ts";

const table = schema.stripeEvent;

export const stripeEventStore = (db: Db): StripeEventStore => ({
  async record(event) {
    await db.insert(table).values(event).onConflictDoNothing();
    const [row] = await db
      .select({ processedAt: table.processedAt })
      .from(table)
      .where(eq(table.id, event.id));
    return { processed: Boolean(row?.processedAt) };
  },
  async failed(id, error) {
    await db.update(table).set({ error }).where(eq(table.id, id));
  },
  async processed(id) {
    await db.update(table).set({ processedAt: new Date(), error: null }).where(eq(table.id, id));
  },
});

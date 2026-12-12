// The Stripe customer a workspace pays through, one per workspace, kept in workspace_billing
// (docs/stripe.md). Plan checkout and balance top-ups both use it.
import { createCustomer, type Stripe } from "@relayrunner/billing";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "./db/index.ts";

const table = schema.workspaceBilling;

/** The workspace's Stripe customer id, or null. Null until the table's migration has run. */
export async function stripeCustomerId(db: Db, workspaceId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ id: table.stripeCustomerId })
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1);
    return row?.id ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** Saves the workspace's customer, keeping any subscription already recorded. */
export async function saveStripeCustomer(db: Db, workspaceId: string, customerId: string) {
  await db
    .insert(table)
    .values({ workspaceId, stripeCustomerId: customerId, updatedAt: new Date() })
    .onConflictDoNothing({ target: table.workspaceId });
}

/** The workspace's customer, created in Stripe and saved on first use. */
export async function ensureStripeCustomer(
  stripe: Stripe,
  db: Db,
  workspace: { id: string; name: string },
  email: string,
): Promise<string> {
  const existing = await stripeCustomerId(db, workspace.id);
  if (existing) return existing;
  const customerId = await createCustomer(stripe, workspace, email);
  await saveStripeCustomer(db, workspace.id, customerId);
  return customerId;
}

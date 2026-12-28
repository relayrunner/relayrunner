import { Hono } from "hono";
import {
  checkAutoTopUpSettings,
  checkTopUpAmount,
  detachCard,
  saveCardCheckoutUrl,
  stripeClient,
  TOP_UP_MAX_CENTS,
  TOP_UP_MIN_CENTS,
  topUpCheckoutUrl,
} from "@relayrunner/billing";
import type { Balance, BalanceLedger } from "@relayrunner/api-types";
import { AppError } from "@relayrunner/errors";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import type { Env } from "../env.ts";
import { requireManager } from "../auth/roles.ts";
import {
  autoTopUpSoon,
  readAutoTopUp,
  recordSavedCard,
  removeSavedCard,
  saveAutoTopUpSettings,
} from "../auto-top-up.ts";
import { readBalance, recordTopUp } from "../balance.ts";
import { readSpend, spendMonths } from "../spend.ts";
import { log } from "../log.ts";
import { dashboardUrl } from "../email.ts";
import { requireFlag } from "../flags.ts";
import { parseLedgerCursor, readLedger } from "../ledger.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { ensureStripeCustomer } from "../stripe-customer.ts";

const balancePage = (env: Env) => `${dashboardUrl(env)}/billing`;

// Whole dollars. checkTopUpAmount answers BALANCE_TOP_UP_AMOUNT for anything out of range.
const TopUpBody = z.object({ amountUsd: z.number() });
const ConfirmBody = z.object({ sessionId: z.string().regex(/^cs_\w+$/) });
// Whole dollars; checkAutoTopUpSettings answers AUTO_TOP_UP_SETTINGS for anything out of range.
const AutoTopUpBody = z.object({
  enabled: z.boolean(),
  thresholdUsd: z.number(),
  amountUsd: z.number(),
});

// A workspace's prepaid balance (src/balance.ts, docs/stripe.md): read it, add money through
// Checkout, list its top-ups and partner runner charges, and ask for a payment to be checked when the
// webhook is late. Owners and admins only, behind the `provider-api` flag with the rest of partner
// compute.
export const balanceRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace, requireFlag("provider-api"), requireManager)
  .get("/", async (c) => {
    const [balance, autoTopUp] = await Promise.all([
      readBalance(c.var.db, c.var.workspace.id),
      readAutoTopUp(c.var.db, c.var.workspace.id),
    ]);
    const body: Balance = {
      ...balance,
      minTopUpUsd: TOP_UP_MIN_CENTS / 100,
      maxTopUpUsd: TOP_UP_MAX_CENTS / 100,
      autoTopUp,
    };
    return c.json(body);
  })
  // The workspace's top-ups and partner runner charges as one list, a page at a time. `before` is
  // the `next` of the page before.
  .get("/ledger", async (c) => {
    const before = c.req.query("before");
    const cursor = before === undefined ? null : parseLedgerCursor(before);
    if (before !== undefined && !cursor) throw new AppError("INVALID_REQUEST");
    const body: BalanceLedger = await readLedger(c.var.db, c.var.workspace.id, cursor);
    return c.json(body);
  })
  // What the workspace's provider jobs cost in a UTC month (`month`, YYYY-MM; this month when left
  // out), by provider and how they were paid for.
  .get("/spend", async (c) => {
    const months = spendMonths();
    const month = c.req.query("month") ?? months[0]!;
    if (!months.includes(month)) throw new AppError("INVALID_REQUEST");
    return c.json(await readSpend(c.var.db, c.var.workspace.installationId, month));
  })
  .post("/top-up", async (c) => {
    const body = TopUpBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    // Checked before the customer is created, so a bad amount leaves nothing behind in Stripe.
    const amountCents = body.data.amountUsd * 100;
    checkTopUpAmount(amountCents);
    const { workspace, db, user } = c.var;
    const stripe = await stripeClient(c.env);
    const url = await topUpCheckoutUrl(stripe, {
      customerId: await ensureStripeCustomer(stripe, db, workspace, user!.email),
      workspaceId: workspace.id,
      userId: user!.id,
      amountCents,
      returnUrl: balancePage(c.env),
    });
    return c.json({ url });
  })
  .post("/confirm", async (c) => {
    const body = ConfirmBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const { workspace, db } = c.var;
    const result = await recordTopUp(
      await stripeClient(c.env),
      db,
      body.data.sessionId,
      workspace.id,
    );
    if ("refused" in result) {
      if (result.refused === "unpaid") throw new AppError("BALANCE_PAYMENT_UNCONFIRMED");
      // Someone else's session, or not a top-up: as if it didn't exist.
      throw new AppError("NOT_FOUND");
    }
    return c.json(result);
  })
  // Auto top-up: on or off, the threshold and the amount. Turning it on needs a saved card, and
  // checks right away in case the balance is already below the threshold.
  .put("/auto-top-up", async (c) => {
    const body = AutoTopUpBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const thresholdCents = body.data.thresholdUsd * 100;
    const amountCents = body.data.amountUsd * 100;
    checkAutoTopUpSettings(thresholdCents, amountCents);
    const { workspace, db, user } = c.var;
    const saved = await saveAutoTopUpSettings(
      db,
      workspace.id,
      { enabled: body.data.enabled, thresholdCents, amountCents },
      user!.id,
    );
    if (!saved.saved) throw new AppError("AUTO_TOP_UP_NO_CARD");
    if (body.data.enabled) autoTopUpSoon(c.env, later(c), workspace.id);
    return c.json(await readAutoTopUp(db, workspace.id));
  })
  // Opens Stripe Checkout in setup mode to save a card for auto top-up.
  .post("/card", async (c) => {
    const { workspace, db, user } = c.var;
    const stripe = await stripeClient(c.env);
    const url = await saveCardCheckoutUrl(stripe, {
      customerId: await ensureStripeCustomer(stripe, db, workspace, user!.email),
      workspaceId: workspace.id,
      userId: user!.id,
      returnUrl: balancePage(c.env),
    });
    return c.json({ url });
  })
  // Back from saving a card: keeps it as the card auto top-up charges, in case the webhook is late.
  .post("/card/confirm", async (c) => {
    const body = ConfirmBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const { workspace, db } = c.var;
    const stripe = await stripeClient(c.env);
    const result = await recordSavedCard(stripe, db, body.data.sessionId, workspace.id);
    if ("refused" in result) {
      if (result.refused === "incomplete") throw new AppError("AUTO_TOP_UP_CARD_UNCONFIRMED");
      throw new AppError("NOT_FOUND");
    }
    if (result.replaced) await detachQuietly(stripe, result.replaced, workspace.id);
    autoTopUpSoon(c.env, later(c), workspace.id);
    return c.json(await readAutoTopUp(db, workspace.id));
  })
  // Forgets the saved card, detaches it in Stripe, and turns auto top-up off.
  .delete("/card", async (c) => {
    const { workspace, db, user } = c.var;
    const removed = await removeSavedCard(db, workspace.id, user!.id);
    if (removed) await detachQuietly(await stripeClient(c.env), removed, workspace.id);
    return c.json(await readAutoTopUp(db, workspace.id));
  });

// The request's waitUntil, or null where there's no execution context (tests), so a background
// refill check only runs where the runtime keeps it alive.
function later(c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } }) {
  try {
    const ctx = c.executionCtx;
    return (promise: Promise<unknown>) => ctx.waitUntil(promise);
  } catch {
    return null;
  }
}

// A card that can't be detached is already forgotten here, so nothing charges it; log and move on.
async function detachQuietly(
  stripe: Awaited<ReturnType<typeof stripeClient>>,
  paymentMethodId: string,
  workspaceId: string,
) {
  await detachCard(stripe, paymentMethodId).catch((error: unknown) =>
    log.warn("auto_top_up.detach_failed", "couldn't detach a removed card", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

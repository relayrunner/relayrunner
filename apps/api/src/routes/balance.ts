import { Hono } from "hono";
import {
  checkTopUpAmount,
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
import { readBalance, recordTopUp } from "../balance.ts";
import { dashboardUrl } from "../email.ts";
import { requireFlag } from "../flags.ts";
import { parseLedgerCursor, readLedger } from "../ledger.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { ensureStripeCustomer } from "../stripe-customer.ts";

const balancePage = (env: Env) => `${dashboardUrl(env)}/settings/balance`;

// Whole dollars. checkTopUpAmount answers BALANCE_TOP_UP_AMOUNT for anything out of range.
const TopUpBody = z.object({ amountUsd: z.number() });
const ConfirmBody = z.object({ sessionId: z.string().regex(/^cs_\w+$/) });

// A workspace's prepaid balance (src/balance.ts, docs/stripe.md): read it, add money through
// Checkout, list its top-ups and partner runner charges, and ask for a payment to be checked when the
// webhook is late. Owners and admins only, behind the `provider-api` flag with the rest of partner
// compute.
export const balanceRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace, requireFlag("provider-api"), requireManager)
  .get("/", async (c) => {
    const body: Balance = {
      ...(await readBalance(c.var.db, c.var.workspace.id)),
      minTopUpUsd: TOP_UP_MIN_CENTS / 100,
      maxTopUpUsd: TOP_UP_MAX_CENTS / 100,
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
  });

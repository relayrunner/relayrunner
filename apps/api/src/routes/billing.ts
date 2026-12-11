import { Hono } from "hono";
import {
  checkoutUrl,
  createCustomer,
  PLAN_IDS,
  portalUrl,
  stripeClient,
} from "@relayrunner/billing";
import { AppError } from "@relayrunner/errors";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import type { Env } from "../env.ts";
import { requireManager } from "../auth/roles.ts";
import { saveStripeCustomer, stripeCustomerId } from "../billing.ts";
import { dashboardUrl } from "../email.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";

const planPage = (env: Env) => `${dashboardUrl(env)}/settings/plan`;

const CheckoutBody = z.object({ plan: z.enum(PLAN_IDS).exclude(["free"]) });

// Paying for a plan (docs/stripe.md): Checkout to subscribe, the customer portal to manage it. Only a
// workspace's owners and admins, behind the `billing` flag until paid plans launch. Both answer a
// Stripe URL for the dashboard to open; the webhook (routes/stripe.ts) changes the plan.
export const billingRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace, requireFlag("billing"), requireManager)
  .post("/checkout", async (c) => {
    const body = CheckoutBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const { workspace, db, user } = c.var;
    const stripe = await stripeClient(c.env);
    let customerId = await stripeCustomerId(db, workspace.id);
    if (!customerId) {
      customerId = await createCustomer(stripe, workspace, user!.email);
      await saveStripeCustomer(db, workspace.id, customerId);
    }
    const url = await checkoutUrl(stripe, {
      customerId,
      plan: body.data.plan,
      workspaceId: workspace.id,
      returnUrl: planPage(c.env),
    });
    return c.json({ url });
  })
  .post("/portal", async (c) => {
    const customerId = await stripeCustomerId(c.var.db, c.var.workspace.id);
    if (!customerId) throw new AppError("NOT_FOUND");
    const url = await portalUrl(await stripeClient(c.env), {
      customerId,
      returnUrl: planPage(c.env),
    });
    return c.json({ url });
  });

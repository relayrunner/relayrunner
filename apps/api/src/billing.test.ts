import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import { app } from "./app.ts";
import { createDb } from "./db/index.ts";
import type { Env } from "./env.ts";
import * as pings from "./operator/ping-queue.ts";
import { billingState } from "./stripe-customer.ts";
import * as testing from "./testing.ts";
import { setWorkspacePlan } from "./workspace-plan.ts";

const SECRET = "whsec_test";
const secret = (value: string) => ({ get: async () => value }) as SecretsStoreSecret;

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    STRIPE_SECRET_KEY: secret("rk_test_123"),
    STRIPE_WEBHOOK_SECRET: secret(SECRET),
    FLAGS_ALL_ON: "on",
  };
});

afterEach(() => vi.unstubAllGlobals());

const PERIOD_END = Math.floor(Date.UTC(2027, 0, 15) / 1000);

/** A subscription as Stripe answers it. */
function subscription(
  workspaceId: string,
  status = "active",
  plan: string | undefined = "paid",
  customer = "cus_1",
) {
  return {
    id: "sub_1",
    object: "subscription",
    customer,
    status,
    metadata: { workspace_id: workspaceId },
    items: {
      object: "list",
      data: [
        {
          id: "si_1",
          current_period_end: PERIOD_END,
          // The lookup key may have moved to a newer price: the plan comes from metadata.
          price: { id: "price_1", lookup_key: null, metadata: plan ? { plan } : {} },
        },
      ],
    },
  };
}

/** Answers Stripe API calls: `routes` maps a path start to the JSON it returns. */
function stubStripe(routes: Record<string, unknown>) {
  const calls: { url: string; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? "") });
    const path = new URL(url).pathname;
    const match = Object.keys(routes).find((start) => path.startsWith(start));
    if (!match)
      return Response.json({ error: { message: `no stub for ${path}` } }, { status: 404 });
    return Response.json(routes[match]);
  });
  return calls;
}

let events = 0;
async function deliver(type: string, object: object) {
  events += 1;
  const payload = JSON.stringify({
    id: `evt_billing_${events}`,
    object: "event",
    type,
    livemode: false,
    created: 1764892800,
    api_version: STRIPE_API_VERSION,
    data: { object },
  });
  const signature = await (
    await stripeClient(env)
  ).webhooks.generateTestHeaderStringAsync({
    payload,
    secret: SECRET,
    cryptoProvider: webhookCrypto,
  });
  return app.request(
    "/api/stripe/webhook",
    { method: "POST", body: payload, headers: { "stripe-signature": signature } },
    env,
  );
}

const planRow = (workspaceId: string) =>
  env.DB.prepare(
    "select plan, ends_at, reason, operator_id from workspace_plan where workspace_id = ?",
  )
    .bind(workspaceId)
    .first<{
      plan: string;
      ends_at: number | null;
      reason: string | null;
      operator_id: string | null;
    }>();

async function workspaceWithCustomer(slug: string, customer: string) {
  const { cookie } = await testing.signIn(env);
  const created = await testing.createWorkspace(env, cookie, slug, slug);
  await env.DB.prepare(
    "insert into workspace_billing (workspace_id, stripe_customer_id, updated_at) values (?, ?, ?)",
  )
    .bind(created.workspace.id, customer, Date.now())
    .run();
  return created;
}

const withRouter = () =>
  ({ ...env, ROUTER: { getByName: () => ({ usage: async () => undefined }) } }) as unknown as Env;

describe("subscription webhooks", () => {
  test("a paid subscription puts the workspace on its plan until the period ends, plus grace", async () => {
    const { workspace } = await workspaceWithCustomer("sub-active", "cus_active");
    const sub = subscription(workspace.id, "active", "paid", "cus_active");
    stubStripe({ "/v1/subscriptions/sub_1": sub });

    expect((await deliver("customer.subscription.created", sub)).status).toBe(200);
    const row = await planRow(workspace.id);
    expect(row).toMatchObject({ plan: "paid", reason: "stripe", operator_id: null });
    expect(row!.ends_at).toBe(PERIOD_END * 1000 + 3 * 24 * 60 * 60 * 1000);
    const billing = await env.DB.prepare(
      "select stripe_subscription_id, subscription_status from workspace_billing where workspace_id = ?",
    )
      .bind(workspace.id)
      .first();
    expect(billing).toEqual({ stripe_subscription_id: "sub_1", subscription_status: "active" });
  });

  test("the Plan page shows an end only once the subscription is canceled", async () => {
    const { workspace, cookie } = await workspaceWithCustomer("sub-cancels", "cus_cancels");
    const shown = async () => {
      const res = await testing.call(withRouter(), "/usage/plan", cookie);
      return (await res.json()) as { plan: string; endsAt: string | null };
    };
    const active = subscription(workspace.id, "active", "paid", "cus_cancels");
    const update = async (change: object) => {
      stubStripe({ "/v1/subscriptions/sub_1": { ...active, ...change } });
      expect((await deliver("customer.subscription.updated", active)).status).toBe(200);
    };
    const end = new Date(PERIOD_END * 1000).toISOString();

    await update({});
    expect(await shown()).toMatchObject({ plan: "paid", endsAt: null });
    // The portal sets either field, depending on the subscription's billing mode.
    await update({ cancel_at: PERIOD_END, cancel_at_period_end: false });
    expect(await shown()).toMatchObject({ plan: "paid", endsAt: end });
    await update({ cancel_at: null, cancel_at_period_end: true });
    expect(await shown()).toMatchObject({ plan: "paid", endsAt: end });
    // Changing their mind takes the end date away.
    await update({ cancel_at: null, cancel_at_period_end: false });
    expect(await shown()).toMatchObject({ plan: "paid", endsAt: null });

    // An operator's trial keeps its own end date.
    const trialEnd = new Date(Date.UTC(2030, 0, 1));
    await setWorkspacePlan(createDb(env.DB), workspace.id, {
      plan: "paid",
      endsAt: trialEnd,
      operatorId: null,
      reason: "trial",
    });
    expect(await shown()).toMatchObject({ endsAt: trialEnd.toISOString() });
  });

  test("still knows the billing account before the cancels_at migration has run", async () => {
    const before = await testing.createTestEnv({ before: "20270101000000" });
    const { cookie } = await testing.signIn(before);
    const { workspace } = await testing.createWorkspace(before, cookie, "pre-cancel", "pre-cancel");
    await before.DB.prepare(
      "insert into workspace_billing (workspace_id, stripe_customer_id, updated_at) values (?, 'cus_pre', 0)",
    )
      .bind(workspace.id)
      .run();
    expect(await billingState(createDb(before.DB), workspace.id)).toEqual({
      account: true,
      subscribed: false,
      cancelsAt: null,
    });
  });

  test("reads the subscription fresh, so a late event for an old state doesn't win", async () => {
    const { workspace } = await workspaceWithCustomer("sub-order", "cus_order");
    stubStripe({
      "/v1/subscriptions/sub_1": subscription(workspace.id, "canceled", "paid", "cus_order"),
    });
    // The event still says active, but Stripe now says canceled.
    await deliver(
      "customer.subscription.updated",
      subscription(workspace.id, "active", "paid", "cus_order"),
    );
    expect(await planRow(workspace.id)).toBeNull();
  });

  test("a canceled subscription puts the workspace back on free, but leaves an operator's plan", async () => {
    const { workspace } = await workspaceWithCustomer("sub-ended", "cus_ended");
    const active = subscription(workspace.id, "active", "paid", "cus_ended");
    stubStripe({ "/v1/subscriptions/sub_1": active });
    await deliver("customer.subscription.created", active);
    expect(await planRow(workspace.id)).toMatchObject({ plan: "paid" });

    const canceled = subscription(workspace.id, "canceled", "paid", "cus_ended");
    stubStripe({ "/v1/subscriptions/sub_1": canceled });
    await deliver("customer.subscription.deleted", canceled);
    expect(await planRow(workspace.id)).toBeNull();

    await env.DB.prepare(
      "insert into workspace_plan (workspace_id, plan, reason, updated_at) values (?, 'paid', 'trial', ?)",
    )
      .bind(workspace.id, Date.now())
      .run();
    await deliver("customer.subscription.deleted", canceled);
    expect(await planRow(workspace.id)).toMatchObject({ plan: "paid", reason: "trial" });
  });

  test("finds the workspace by customer when the metadata is missing, and syncs on checkout", async () => {
    const { workspace } = await workspaceWithCustomer("sub-checkout", "cus_checkout");
    const sub = { ...subscription(workspace.id, "active", "paid", "cus_checkout"), metadata: {} };
    stubStripe({ "/v1/subscriptions/sub_1": sub });
    await deliver("checkout.session.completed", {
      id: "cs_1",
      object: "checkout.session",
      subscription: "sub_1",
    });
    expect(await planRow(workspace.id)).toMatchObject({ plan: "paid" });
  });

  test("tells operators once when a workspace subscribes, cancels, resumes or stops paying", async () => {
    const { workspace } = await workspaceWithCustomer("sub-pings", "cus_pings");
    const ping = vi.spyOn(pings, "enqueueOperatorPing").mockResolvedValue(true);
    const active = subscription(workspace.id, "active", "paid", "cus_pings");
    // Stripe sends several events for one change; each step delivers it twice.
    const heard = async (change: object) => {
      ping.mockClear();
      stubStripe({ "/v1/subscriptions/sub_1": { ...active, ...change } });
      await deliver("customer.subscription.updated", active);
      await deliver("customer.subscription.updated", active);
      return ping.mock.calls.map(([message]) => message);
    };

    expect(await heard({ status: "incomplete" })).toEqual([]);
    expect(await heard({})).toEqual([
      expect.objectContaining({
        kind: "plan_changed",
        change: "subscribed",
        workspaceId: workspace.id,
        plan: "paid",
      }),
    ]);
    // A late payment keeps the plan, so there's nothing to say yet.
    expect(await heard({ status: "past_due" })).toEqual([]);
    expect(await heard({})).toEqual([]);
    expect(await heard({ cancel_at: PERIOD_END })).toEqual([
      expect.objectContaining({ change: "canceled", endsAt: PERIOD_END * 1000 }),
    ]);
    expect(await heard({})).toEqual([expect.objectContaining({ change: "resumed" })]);
    expect(await heard({ status: "unpaid" })).toEqual([
      expect.objectContaining({ change: "ended", status: "unpaid" }),
    ]);
    // A plan that was canceled ahead of time ends quietly: its end date was already announced.
    await heard({ cancel_at: PERIOD_END });
    expect(await heard({ status: "canceled", cancel_at: PERIOD_END })).toEqual([]);
    ping.mockRestore();
  });

  test("ignores a price whose metadata names no plan", async () => {
    const { workspace } = await workspaceWithCustomer("sub-unknown", "cus_unknown");
    const sub = subscription(workspace.id, "active", "something_else", "cus_unknown");
    stubStripe({ "/v1/subscriptions/sub_1": sub });
    await deliver("customer.subscription.created", sub);
    expect(await planRow(workspace.id)).toBeNull();
  });
});

describe("POST /api/billing", () => {
  test("checkout creates the workspace's customer once and answers the Checkout URL", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(env, cookie, "buy", "buy");
    const calls = stubStripe({
      "/v1/customers": { id: "cus_new", object: "customer" },
      "/v1/prices": {
        object: "list",
        data: [{ id: "price_paid", lookup_key: "paid", metadata: { plan: "paid" } }],
        has_more: false,
      },
      "/v1/checkout/sessions": { id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" },
    });
    const checkout = () => testing.call(env, "/billing/checkout", active, { plan: "paid" });

    const first = await checkout();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ url: "https://checkout.stripe.com/c/cs_new" });
    await checkout();
    expect(calls.filter((c) => c.url.endsWith("/v1/customers"))).toHaveLength(1);
    const session = calls.find((c) => c.url.endsWith("/v1/checkout/sessions"))!.body;
    expect(session).toContain("customer=cus_new");
    expect(session).toContain(`client_reference_id=${workspace.id}`);
    expect(decodeURIComponent(session)).toContain(
      `subscription_data[metadata][workspace_id]=${workspace.id}`,
    );

    const portal = stubStripe({
      "/v1/billing_portal/sessions": { id: "bps_1", url: "https://billing.stripe.com/p/session/1" },
    });
    const opened = await testing.call(env, "/billing/portal", active, {});
    expect(await opened.json()).toEqual({ url: "https://billing.stripe.com/p/session/1" });
    expect(portal[0]?.body).toContain("customer=cus_new");
  });

  test("subscribing during a trial keeps its free days and pays when it ends", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(env, cookie, "try", "try");
    const calls = stubStripe({
      "/v1/customers": { id: "cus_try", object: "customer" },
      "/v1/prices": {
        object: "list",
        data: [{ id: "price_paid", lookup_key: "paid", metadata: { plan: "paid" } }],
        has_more: false,
      },
      "/v1/checkout/sessions": { id: "cs_try", url: "https://checkout.stripe.com/c/cs_try" },
    });
    const HOUR = 60 * 60 * 1000;
    const onTrial = async (endsAt: Date | null) => {
      await setWorkspacePlan(createDb(env.DB), workspace.id, {
        plan: "paid",
        endsAt,
        operatorId: null,
        reason: "trial",
      });
      const res = await testing.call(withRouter(), "/usage/plan", active);
      return ((await res.json()) as { upgrade: { firstCharge: string | null } | null }).upgrade;
    };
    const checkoutBody = async () => {
      calls.length = 0;
      const res = await testing.call(env, "/billing/checkout", active, { plan: "paid" });
      expect(res.status).toBe(200);
      return decodeURIComponent(calls.find((c) => c.url.endsWith("/checkout/sessions"))!.body);
    };

    const end = new Date(Math.floor(Date.now() / 1000) * 1000 + 14 * 24 * HOUR);
    expect(await onTrial(end)).toMatchObject({ firstCharge: end.toISOString() });
    // Every page says so (the bar reads the workspace, the Plan page its usage).
    const said = async () => {
      const [current, usage] = await Promise.all(
        ["/workspaces/current", "/usage/plan"].map(async (path) => {
          const res = await testing.call(withRouter(), path, active);
          return (await res.json()) as { trial: unknown };
        }),
      );
      return [current!.trial, usage!.trial];
    };
    expect(await said()).toEqual([{ plan: "Paid", endsAt: end.toISOString() }, true]);
    expect(await checkoutBody()).toContain(`subscription_data[trial_end]=${end.getTime() / 1000}`);
    // Stripe refuses a trial that ends within 48 hours, so this one pays right away.
    expect(await onTrial(new Date(Date.now() + 47 * HOUR))).toMatchObject({ firstCharge: null });
    expect(await checkoutBody()).not.toContain("trial_end");
    // On the plan for good, so there's nothing to buy.
    expect(await onTrial(null)).toBeNull();
    expect(await said()).toEqual([null, false]);
    // Already paying, even if an operator gave it a trial since: a second one would bill it twice.
    await env.DB.prepare(
      "update workspace_billing set subscription_status = 'active' where workspace_id = ?",
    )
      .bind(workspace.id)
      .run();
    expect(await onTrial(end)).toBeNull();
    expect(await said()).toEqual([null, false]);
    const refused = await testing.call(env, "/billing/checkout", active, { plan: "paid" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ALREADY_SUBSCRIBED" } });
  });

  test("a subscription started during a trial replaces it and lasts past its end", async () => {
    const { workspace } = await workspaceWithCustomer("sub-trial", "cus_trial");
    await setWorkspacePlan(createDb(env.DB), workspace.id, {
      plan: "paid",
      endsAt: new Date(PERIOD_END * 1000),
      operatorId: null,
      reason: "trial",
    });
    const sub = subscription(workspace.id, "trialing", "paid", "cus_trial");
    stubStripe({ "/v1/subscriptions/sub_1": sub });
    await deliver("customer.subscription.created", sub);
    const row = await planRow(workspace.id);
    expect(row).toMatchObject({ plan: "paid", reason: "stripe" });
    expect(row!.ends_at).toBeGreaterThan(PERIOD_END * 1000);
  });

  test("checkout refuses a price whose metadata doesn't name the plan", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "nometa", "nometa");
    stubStripe({
      "/v1/customers": { id: "cus_nometa", object: "customer" },
      "/v1/prices": {
        object: "list",
        data: [{ id: "price_paid", lookup_key: "paid", metadata: {} }],
        has_more: false,
      },
    });
    const res = await testing.call(env, "/billing/checkout", active, { plan: "paid" });
    expect(await res.json()).toMatchObject({ error: { code: "STRIPE_PRICE_MISSING" } });
  });

  test("refuses free, members, and workspaces without the flag", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "nobuy", "nobuy");
    expect((await testing.call(env, "/billing/checkout", active, { plan: "free" })).status).toBe(
      400,
    );
    expect(
      (
        await testing.call({ ...env, FLAGS_ALL_ON: undefined }, "/billing/checkout", active, {
          plan: "paid",
        })
      ).status,
    ).toBe(404);
    expect((await testing.call(env, "/billing/portal", active, {})).status).toBe(404);
  });
});

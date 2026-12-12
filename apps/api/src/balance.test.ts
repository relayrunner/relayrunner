import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import type { Balance } from "@relayrunner/api-types";
import { app } from "./app.ts";
import type { Env } from "./env.ts";
import * as testing from "./testing.ts";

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

/** Answers Stripe API calls: `routes` maps a path start to the JSON it returns, longest match first. */
function stubStripe(routes: Record<string, unknown>) {
  const calls: { method: string; url: string; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url, body: String(init?.body ?? "") });
    const path = new URL(url).pathname;
    const match = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((start) => path.startsWith(start));
    if (!match)
      return Response.json({ error: { message: `no stub for ${path}` } }, { status: 404 });
    return Response.json(routes[match]);
  });
  return calls;
}

let events = 0;
async function deliver(type: string, object: object, id = `evt_balance_${++events}`) {
  const payload = JSON.stringify({
    id,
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

let sessions = 0;

/** A workspace with a Stripe customer, and a paid $25 top-up session for it as Stripe answers it. */
async function paidTopUp(slug: string, change: Record<string, unknown> = {}) {
  const { cookie, user } = await testing.signIn(env);
  const created = await testing.createWorkspace(env, cookie, slug, slug);
  const customer = `cus_${slug}`;
  await env.DB.prepare(
    "insert into workspace_billing (workspace_id, stripe_customer_id, updated_at) values (?, ?, ?)",
  )
    .bind(created.workspace.id, customer, Date.now())
    .run();
  sessions += 1;
  const metadata = {
    purpose: "balance_top_up",
    workspace_id: created.workspace.id,
    user_id: user.id,
  };
  const session = {
    id: `cs_${sessions}`,
    object: "checkout.session",
    mode: "payment",
    customer,
    currency: "usd",
    amount_total: 2500,
    payment_status: "paid",
    metadata,
    payment_intent: {
      id: `pi_${sessions}`,
      object: "payment_intent",
      status: "succeeded",
      customer,
      currency: "usd",
      amount: 2500,
      amount_received: 2500,
      metadata,
    },
    ...change,
  };
  // The event carries the session unexpanded; the handler reads it again from Stripe.
  const event = { ...session, payment_intent: session.payment_intent.id };
  return { ...created, user, session, event };
}

const credits = (workspaceId: string) =>
  env.DB.prepare(
    "select amount_micros, source, idempotency_key, stripe_payment_intent_id, stripe_checkout_session_id, stripe_customer_id, created_by, github_account_id from balance_credit where workspace_id = ?",
  )
    .bind(workspaceId)
    .all()
    .then((result) => result.results);

const confirm = (cookie: string, sessionId: string) =>
  testing.call(env, "/balance/confirm", cookie, { sessionId });

describe("crediting a top-up", () => {
  test("the webhook credits a paid top-up once, however often it's delivered", async () => {
    const { workspace, cookie, user, session, event } = await paidTopUp("topup-webhook");
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });

    expect((await deliver("checkout.session.completed", event, "evt_topup_1")).status).toBe(200);
    // The same event again, and a different event for the same payment.
    await deliver("checkout.session.completed", event, "evt_topup_1");
    await deliver("checkout.session.async_payment_succeeded", event);

    expect(await credits(workspace.id)).toEqual([
      {
        amount_micros: 25_000_000,
        source: "stripe",
        idempotency_key: session.payment_intent.id,
        stripe_payment_intent_id: session.payment_intent.id,
        stripe_checkout_session_id: session.id,
        stripe_customer_id: `cus_topup-webhook`,
        created_by: user.id,
        github_account_id: workspace.installationId,
      },
    ]);
    const balance = (await (await testing.call(env, "/balance", cookie)).json()) as Balance;
    expect(balance).toMatchObject({ balanceMicros: 25_000_000, minTopUpUsd: 10, maxTopUpUsd: 500 });
    expect(balance.topUps).toEqual([
      {
        id: expect.any(String),
        amountMicros: 25_000_000,
        createdAt: expect.any(String),
        createdBy: { name: user.name, image: user.image ?? null },
      },
    ]);
  });

  test("the return page credits a payment the webhook hasn't reached, and the webhook adds nothing", async () => {
    const { workspace, cookie, session, event } = await paidTopUp("topup-return");
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });

    const first = await confirm(cookie, session.id);
    expect(await first.json()).toEqual({ credited: true });
    expect(await (await confirm(cookie, session.id)).json()).toEqual({ credited: false });
    await deliver("checkout.session.completed", event);
    expect(await credits(workspace.id)).toHaveLength(1);
  });

  test("the return page and the webhook racing credit once", async () => {
    const { workspace, cookie, session, event } = await paidTopUp("topup-race");
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });

    const [hook, page] = await Promise.all([
      deliver("checkout.session.completed", event),
      confirm(cookie, session.id),
    ]);
    expect(hook.status).toBe(200);
    expect(page.status).toBe(200);
    expect(await credits(workspace.id)).toHaveLength(1);
  });

  test("a redirect alone grants nothing until Stripe confirms the payment", async () => {
    const { workspace, cookie, session, event } = await paidTopUp("topup-unpaid", {
      payment_status: "unpaid",
    });
    const unpaid = {
      ...session,
      payment_intent: { ...session.payment_intent, status: "processing" },
    };
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: unpaid });

    const res = await confirm(cookie, session.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "BALANCE_PAYMENT_UNCONFIRMED" } });
    await deliver("checkout.session.completed", event);
    expect(await credits(workspace.id)).toEqual([]);
  });

  test("never credits a payment that doesn't match the workspace's customer or amount", async () => {
    const { workspace, cookie, session, event } = await paidTopUp("topup-mismatch");
    const wrong = { ...session, customer: "cus_someone_else" };
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: wrong });

    // Acknowledged, so Stripe stops retrying, but nothing is credited.
    expect((await deliver("checkout.session.completed", event)).status).toBe(200);
    expect((await confirm(cookie, session.id)).status).toBe(404);

    const short = {
      ...session,
      payment_intent: { ...session.payment_intent, amount_received: 1000 },
    };
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: short });
    expect((await confirm(cookie, session.id)).status).toBe(404);
    expect(await credits(workspace.id)).toEqual([]);
  });

  test("another workspace's return page can't claim a top-up", async () => {
    const { workspace, session } = await paidTopUp("topup-owner");
    const { cookie: other } = await paidTopUp("topup-thief");
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });

    expect((await confirm(other, session.id)).status).toBe(404);
    expect(await credits(workspace.id)).toEqual([]);
  });

  test("credits outlive the workspace they were paid into", async () => {
    const { workspace, cookie, session } = await paidTopUp("topup-gone");
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });
    await confirm(cookie, session.id);

    await env.DB.prepare("delete from github_installation where id = ?")
      .bind(workspace.installationId)
      .run();
    // The workspace's own rows cascade away; its credits stay.
    const billing = await env.DB.prepare("select 1 from workspace_billing where workspace_id = ?")
      .bind(workspace.id)
      .first();
    expect(billing).toBeNull();
    expect(await credits(workspace.id)).toHaveLength(1);
  });
});

describe("POST /api/balance/top-up", () => {
  test("opens a card-only Checkout payment on the workspace's customer", async () => {
    const { cookie, user } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "fund",
      "fund",
    );
    const calls = stubStripe({
      "/v1/customers": { id: "cus_fund", object: "customer" },
      "/v1/checkout/sessions": { id: "cs_fund", url: "https://checkout.stripe.com/c/cs_fund" },
    });

    const res = await testing.call(env, "/balance/top-up", active, { amountUsd: 25 });
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/c/cs_fund" });
    await testing.call(env, "/balance/top-up", active, { amountUsd: 40 });
    expect(calls.filter((c) => c.url.endsWith("/v1/customers"))).toHaveLength(1);

    const body = decodeURIComponent(
      calls.find((c) => c.url.endsWith("/v1/checkout/sessions"))!.body,
    );
    expect(body).toContain("mode=payment");
    expect(body).toContain("customer=cus_fund");
    expect(body).toContain("allowed_payment_method_types[0]=card");
    expect(body).toContain("managed_payments[enabled]=false");
    expect(body).toContain("line_items[0][price_data][currency]=usd");
    expect(body).toContain("line_items[0][price_data][unit_amount]=2500");
    for (const prefix of ["metadata", "payment_intent_data[metadata]"]) {
      expect(body).toContain(`${prefix}[workspace_id]=${workspace.id}`);
      expect(body).toContain(`${prefix}[user_id]=${user.id}`);
      expect(body).toContain(`${prefix}[purpose]=balance_top_up`);
    }
    expect(body).toContain("/settings/balance?session_id={CHECKOUT_SESSION_ID}");
  });

  test("refuses amounts outside $10 to $500 before calling Stripe", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "range", "range");
    const calls = stubStripe({});
    for (const amountUsd of [5, 9, 501, 12.5]) {
      const res = await testing.call(env, "/balance/top-up", active, { amountUsd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "BALANCE_TOP_UP_AMOUNT" } });
    }
    expect(calls).toEqual([]);
  });
});

describe("who can use the balance", () => {
  test("only owners and admins", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "roles", "roles");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const admin = await testing.joinWorkspace(env, workspace.id, "admin");

    expect((await testing.call(env, "/balance", member.cookie)).status).toBe(403);
    expect(
      (await testing.call(env, "/balance/top-up", member.cookie, { amountUsd: 25 })).status,
    ).toBe(403);
    expect((await confirm(member.cookie, "cs_1")).status).toBe(403);
    expect((await testing.call(env, "/balance", admin.cookie)).status).toBe(200);
  });

  test("only behind the provider-api flag", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "noflag", "noflag");
    const off = { ...env, FLAGS_ALL_ON: undefined };
    expect((await testing.call(off, "/balance", active)).status).toBe(404);
    expect((await testing.call(off, "/balance/top-up", active, { amountUsd: 25 })).status).toBe(
      404,
    );
    expect(
      (await testing.call(off, "/balance/confirm", active, { sessionId: "cs_1" })).status,
    ).toBe(404);
  });
});

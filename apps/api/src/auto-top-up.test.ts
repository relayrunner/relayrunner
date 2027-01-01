import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import type { AutoTopUp, Balance, BalanceLedger } from "@relayrunner/api-types";
import { app } from "./app.ts";
import { CHARGE_LOCK_MS, runAutoTopUp } from "./auto-top-up.ts";
import { createDb } from "./db/index.ts";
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

type Answer = unknown | { status: number; body: unknown };
const isAnswer = (value: unknown): value is { status: number; body: unknown } =>
  typeof value === "object" && value !== null && "status" in value && "body" in value;

/**
 * Answers Stripe API calls: `routes` maps "METHOD /path start" (or a bare path start, any method)
 * to the JSON it returns, or to a function of the call's body. Longest match first.
 */
function stubStripe(routes: Record<string, Answer | ((body: string) => Answer)>) {
  const calls: { method: string; path: string; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    const body = decodeURIComponent(String(init?.body ?? ""));
    calls.push({ method, path, body });
    const match = Object.keys(routes)
      .filter((key) => {
        const [m, p] = key.includes(" ") ? key.split(" ") : [null, key];
        return (m === null || m === method) && path.startsWith(p!);
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!match)
      return Response.json({ error: { message: `no stub for ${path}` } }, { status: 404 });
    const route = routes[match];
    const answer = typeof route === "function" ? route(body) : route;
    return isAnswer(answer)
      ? Response.json(answer.body, { status: answer.status })
      : Response.json(answer);
  });
  return calls;
}

let events = 0;
async function deliver(type: string, object: object) {
  const payload = JSON.stringify({
    id: `evt_auto_${++events}`,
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

/** A workspace with a Stripe customer. */
async function workspaceWithCustomer(slug: string) {
  const { cookie, user } = await testing.signIn(env);
  const created = await testing.createWorkspace(env, cookie, slug, slug);
  const customer = `cus_${slug}`;
  await env.DB.prepare(
    "insert into workspace_billing (workspace_id, stripe_customer_id, updated_at) values (?, ?, ?)",
  )
    .bind(created.workspace.id, customer, Date.now())
    .run();
  return { ...created, user, customer };
}

let sessions = 0;

/** A finished setup Checkout that saved a Visa ending 4242, as Stripe answers it expanded. */
function savedCardSession(
  workspaceId: string,
  customer: string,
  userId: string,
  pm = `pm_${++sessions}`,
) {
  const metadata = { purpose: "auto_top_up_card", workspace_id: workspaceId, user_id: userId };
  return {
    id: `cs_setup_${++sessions}`,
    object: "checkout.session",
    mode: "setup",
    status: "complete",
    customer,
    metadata,
    setup_intent: {
      id: `seti_${sessions}`,
      object: "setup_intent",
      status: "succeeded",
      usage: "off_session",
      customer,
      payment_method: {
        id: pm,
        object: "payment_method",
        customer,
        card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 },
      },
    },
  };
}

/** A workspace with a saved card and auto top-up on at $10 / $25. */
async function withCard(slug: string) {
  const setup = await workspaceWithCustomer(slug);
  const session = savedCardSession(setup.workspace.id, setup.customer, setup.user.id);
  stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });
  const res = await testing.call(env, "/balance/card/confirm", setup.cookie, {
    sessionId: session.id,
  });
  expect(res.status).toBe(200);
  vi.unstubAllGlobals();
  return { ...setup, pm: session.setup_intent.payment_method.id };
}

const credit = (workspaceId: string, usd: number) =>
  env.DB.prepare(
    "insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, created_at) values (?, ?, 1, ?, 'stripe', ?, ?)",
  )
    .bind(crypto.randomUUID(), workspaceId, usd * 1_000_000, crypto.randomUUID(), Date.now())
    .run();

const credits = (workspaceId: string) =>
  env.DB.prepare(
    "select amount_micros, source, idempotency_key from balance_credit where workspace_id = ? order by created_at",
  )
    .bind(workspaceId)
    .all()
    .then((result) => result.results);

const read = async (cookie: string) =>
  ((await (await testing.call(env, "/balance", cookie)).json()) as Balance).autoTopUp;

/** A successful off-session charge of `amount` cents, as Stripe answers it. */
const paid = (
  id: string,
  workspaceId: string,
  customer: string,
  attemptId = "attempt",
  amount = 2500,
) => ({
  id,
  object: "payment_intent",
  status: "succeeded",
  customer,
  currency: "usd",
  amount,
  amount_received: amount,
  metadata: { purpose: "auto_top_up", workspace_id: workspaceId, attempt_id: attemptId },
});

/** The refill attempt holding the workspace's lock, if any. */
const attemptOf = async (workspaceId: string) =>
  (
    await env.DB.prepare("select charging_attempt_id as id from auto_top_up where workspace_id = ?")
      .bind(workspaceId)
      .first<{ id: string | null }>()
  )?.id ?? null;

/** Stripe's answer to listing PaymentIntents. */
const list = (...data: object[]) => ({
  object: "list",
  data,
  has_more: false,
  url: "/v1/payment_intents",
});

describe("saving a card", () => {
  test("the return page keeps the card and turns auto top-up on with the defaults", async () => {
    const { cookie } = await withCard("card-save");
    expect(await read(cookie)).toEqual<AutoTopUp>({
      enabled: true,
      thresholdUsd: 10,
      amountUsd: 25,
      maxThresholdUsd: 1000,
      card: { brand: "visa", last4: "4242", expMonth: 12, expYear: 2030 },
      failure: null,
      monthUsd: 0,
      monthMaxUsd: 1000,
    });
  });

  test("opens a setup-mode Checkout for off-session use on the workspace's customer", async () => {
    const { cookie, workspace, customer } = await workspaceWithCustomer("card-open");
    const calls = stubStripe({
      "/v1/checkout/sessions": { id: "cs_x", url: "https://checkout.stripe.com/c/cs_x" },
    });
    const res = await testing.call(env, "/balance/card", cookie, {});
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/c/cs_x" });
    const body = calls[0]!.body;
    expect(body).toContain("mode=setup");
    expect(body).toContain(`customer=${customer}`);
    expect(body).toContain("allowed_payment_method_types[0]=card");
    expect(body).toContain(`setup_intent_data[metadata][workspace_id]=${workspace.id}`);
    expect(body).toContain("metadata[purpose]=auto_top_up_card");
    expect(body).toContain("/billing?setup_session_id={CHECKOUT_SESSION_ID}");
  });

  test("the webhook saves it too, and a new card replaces and detaches the old one", async () => {
    const { cookie, workspace, customer, user, pm } = await withCard("card-replace");
    const session = savedCardSession(workspace.id, customer, user.id, "pm_new");
    const calls = stubStripe({
      [`/v1/checkout/sessions/${session.id}`]: session,
      "/v1/payment_methods/": { id: pm, object: "payment_method" },
    });
    const event = { ...session, setup_intent: session.setup_intent.id };
    expect((await deliver("checkout.session.completed", event)).status).toBe(200);
    // Redelivered: the same card, nothing to replace.
    await deliver("checkout.session.completed", event);
    expect(calls.filter((c) => c.path === `/v1/payment_methods/${pm}/detach`)).toHaveLength(1);
    const row = await env.DB.prepare(
      "select payment_method_id from auto_top_up where workspace_id = ?",
    )
      .bind(workspace.id)
      .first();
    expect(row).toEqual({ payment_method_id: "pm_new" });
    expect((await read(cookie)).card?.last4).toBe("4242");
  });

  test("never keeps a card saved on another customer", async () => {
    const { cookie, workspace, user } = await workspaceWithCustomer("card-other");
    const session = savedCardSession(workspace.id, "cus_someone_else", user.id);
    stubStripe({ [`/v1/checkout/sessions/${session.id}`]: session });
    const res = await testing.call(env, "/balance/card/confirm", cookie, { sessionId: session.id });
    expect(res.status).toBe(404);
    expect((await read(cookie)).card).toBeNull();
  });

  test("removing the card detaches it and turns auto top-up off", async () => {
    const { cookie, pm } = await withCard("card-remove");
    const calls = stubStripe({ "/v1/payment_methods/": { id: pm, object: "payment_method" } });
    const res = await testing.call(env, "/balance/card", cookie, undefined, "DELETE");
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.path)).toEqual([`/v1/payment_methods/${pm}/detach`]);
    const after = await read(cookie);
    expect(after.card).toBeNull();
    expect(after.enabled).toBe(false);
  });
});

describe("PUT /api/balance/auto-top-up", () => {
  test("saves the threshold and amount", async () => {
    const { cookie } = await withCard("settings-save");
    const res = await testing.call(
      env,
      "/balance/auto-top-up",
      cookie,
      // A zero threshold, so turning it on doesn't start a refill here.
      { enabled: true, thresholdUsd: 0, amountUsd: 100 },
      "PUT",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true, thresholdUsd: 0, amountUsd: 100 });
  });

  test("refuses amounts out of range or not whole dollars", async () => {
    const { cookie } = await withCard("settings-range");
    for (const body of [
      { enabled: true, thresholdUsd: -1, amountUsd: 25 },
      { enabled: true, thresholdUsd: 1001, amountUsd: 25 },
      { enabled: true, thresholdUsd: 10, amountUsd: 0 },
      { enabled: true, thresholdUsd: 10, amountUsd: 501 },
      { enabled: true, thresholdUsd: 10.5, amountUsd: 25 },
    ]) {
      const res = await testing.call(env, "/balance/auto-top-up", cookie, body, "PUT");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "AUTO_TOP_UP_SETTINGS",
      );
    }
  });

  test("won't turn on without a saved card, but saves settings while off", async () => {
    const { cookie } = await workspaceWithCustomer("settings-no-card");
    const on = await testing.call(
      env,
      "/balance/auto-top-up",
      cookie,
      { enabled: true, thresholdUsd: 10, amountUsd: 25 },
      "PUT",
    );
    expect(((await on.json()) as { error: { code: string } }).error.code).toBe(
      "AUTO_TOP_UP_NO_CARD",
    );
    const off = await testing.call(
      env,
      "/balance/auto-top-up",
      cookie,
      { enabled: false, thresholdUsd: 20, amountUsd: 50 },
      "PUT",
    );
    expect(await off.json()).toMatchObject({ enabled: false, thresholdUsd: 20, amountUsd: 50 });
  });

  test("members can't change it", async () => {
    const { workspace } = await withCard("settings-member");
    const member = await testing.joinWorkspace(env, workspace.id, "member");
    const res = await testing.call(
      env,
      "/balance/auto-top-up",
      member.cookie,
      { enabled: false, thresholdUsd: 10, amountUsd: 25 },
      "PUT",
    );
    expect(res.status).toBe(403);
  });
});

describe("refilling", () => {
  const db = () => createDb(env.DB);

  test("charges the saved card off-session when the spendable balance is below the threshold, and credits it once", async () => {
    const { cookie, workspace, customer, pm } = await withCard("refill-charge");
    await credit(workspace.id, 4);
    const calls = stubStripe({
      "POST /v1/payment_intents": paid("pi_refill", workspace.id, customer),
    });
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("credited");
    const body = calls[0]!.body;
    expect(body).toContain("amount=2500");
    expect(body).toContain(`customer=${customer}`);
    expect(body).toContain(`payment_method=${pm}`);
    expect(body).toContain("off_session=true");
    expect(body).toContain("confirm=true");
    expect(body).toContain("metadata[purpose]=auto_top_up");

    // Now $29 spendable, above the threshold: nothing more to do.
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("above_threshold");
    // The webhook for the same payment adds nothing.
    await deliver("payment_intent.succeeded", paid("pi_refill", workspace.id, customer));
    expect(await credits(workspace.id)).toEqual([
      expect.objectContaining({ source: "stripe" }),
      { amount_micros: 25_000_000, source: "auto_top_up", idempotency_key: "pi_refill" },
    ]);
    const ledger = (await (
      await testing.call(env, "/balance/ledger", cookie)
    ).json()) as BalanceLedger;
    expect(ledger.entries[0]).toMatchObject({ kind: "top-up", auto: true, createdBy: null });
    expect((await read(cookie)).monthUsd).toBe(25);
  });

  test("counts holds: money held for running jobs isn't spendable", async () => {
    const { workspace, customer } = await withCard("refill-holds");
    await credit(workspace.id, 30);
    await env.DB.prepare(
      "insert into balance_hold (hold_id, request_id, workspace_id, provider, label, amount_micros, state, created_at) values ('h1', 'r1', ?, 'mock', 'l', ?, 'active', ?)",
    )
      .bind(workspace.id, 25_000_000, Date.now())
      .run();
    stubStripe({ "POST /v1/payment_intents": paid("pi_holds", workspace.id, customer) });
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("credited");
  });

  test("only one refill runs at a time", async () => {
    const { workspace, customer } = await withCard("refill-once");
    let charges = 0;
    stubStripe({
      "POST /v1/payment_intents": () => {
        charges += 1;
        return paid(`pi_once_${charges}`, workspace.id, customer);
      },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => runAutoTopUp(env, db(), workspace.id)),
    );
    expect(charges).toBe(1);
    expect(outcomes.filter((o) => o === "credited")).toHaveLength(1);
  });

  test("does nothing while off, or when the month's most is reached", async () => {
    const { cookie, workspace } = await withCard("refill-off");
    const calls = stubStripe({});
    await testing.call(
      env,
      "/balance/auto-top-up",
      cookie,
      { enabled: false, thresholdUsd: 10, amountUsd: 25 },
      "PUT",
    );
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("off");

    const month = await withCard("refill-month");
    await env.DB.prepare(
      "insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, created_at) values ('m1', ?, 1, ?, 'auto_top_up', 'pi_month', ?)",
    )
      .bind(month.workspace.id, 990_000_000, Date.now())
      .run();
    // $990 spendable is above the threshold, so drop the threshold check out of the way.
    await env.DB.prepare("update auto_top_up set threshold_cents = 100000 where workspace_id = ?")
      .bind(month.workspace.id)
      .run();
    expect(await runAutoTopUp(env, db(), month.workspace.id)).toBe("month_max");
    expect(calls).toHaveLength(0);
  });

  test("a declined card turns auto top-up off and keeps why", async () => {
    const { cookie, workspace } = await withCard("refill-declined");
    // The owner sends this workspace's emails to another address.
    await env.DB.prepare(
      "insert into notification_email (user_id, workspace_id, email, confirmed_at, updated_at) select user_id, workspace_id, 'billing@work.example', 1, 1 from workspace_member where workspace_id = ?",
    )
      .bind(workspace.id)
      .run();
    const send = vi.fn(async (_message: { to: string }) => ({ messageId: "m" }));
    const mailEnv = { ...env, EMAIL: { send } as unknown as SendEmail };
    stubStripe({
      "POST /v1/payment_intents": {
        status: 402,
        body: {
          error: {
            type: "card_error",
            code: "card_declined",
            decline_code: "insufficient_funds",
            message: "Your card has insufficient funds.",
          },
        },
      },
    });
    expect(await runAutoTopUp(mailEnv, db(), workspace.id)).toBe("failed");
    expect(send.mock.calls.map(([{ to }]) => to)).toEqual(["billing@work.example"]);
    const after = await read(cookie);
    expect(after.enabled).toBe(false);
    expect(after.failure).toMatchObject({
      kind: "declined",
      message: "Your card has insufficient funds.",
    });
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("off");

    // Turning it on again clears the failure.
    await testing.call(
      env,
      "/balance/auto-top-up",
      cookie,
      { enabled: true, thresholdUsd: 0, amountUsd: 25 },
      "PUT",
    );
    expect((await read(cookie)).failure).toBeNull();
  });

  test("a bank asking to authenticate turns it off as action_required", async () => {
    const { cookie, workspace } = await withCard("refill-sca");
    stubStripe({
      "POST /v1/payment_intents": {
        status: 402,
        body: {
          error: {
            type: "card_error",
            code: "authentication_required",
            message: "This payment requires authentication.",
          },
        },
      },
    });
    expect(await runAutoTopUp(env, db(), workspace.id)).toBe("failed");
    expect((await read(cookie)).failure?.kind).toBe("action_required");
  });

  test("an error that says nothing about the card keeps the lock and leaves it on, and the webhook credits a charge that went through", async () => {
    const { cookie, workspace, customer } = await withCard("refill-error");
    stubStripe({
      "POST /v1/payment_intents": {
        status: 500,
        body: { error: { type: "api_error", message: "Stripe is down." } },
      },
    });
    const now = Date.now();
    expect(await runAutoTopUp(env, db(), workspace.id, now)).toBe("error");
    expect((await read(cookie)).enabled).toBe(true);
    // Locked until it passes.
    expect(await runAutoTopUp(env, db(), workspace.id, now + 1000)).toBe("busy");

    const intent = paid("pi_late", workspace.id, customer, (await attemptOf(workspace.id))!);
    stubStripe({ "/v1/payment_intents/pi_late": intent });
    expect((await deliver("payment_intent.succeeded", intent)).status).toBe(200);
    expect(await credits(workspace.id)).toEqual([
      { amount_micros: 25_000_000, source: "auto_top_up", idempotency_key: "pi_late" },
    ]);
    // The credit freed its attempt; $25 is above the $10 threshold.
    expect(await attemptOf(workspace.id)).toBeNull();
    expect(await runAutoTopUp(env, db(), workspace.id, now + 2000)).toBe("above_threshold");
  });

  test("a webhook for an earlier payment never frees a later refill's lock", async () => {
    const { workspace, customer } = await withCard("refill-old-webhook");
    stubStripe({
      "POST /v1/payment_intents": (body: string) =>
        paid("pi_first", workspace.id, customer, /attempt_id]=([\w-]+)/.exec(body)![1]),
    });
    const now = Date.now();
    expect(await runAutoTopUp(env, db(), workspace.id, now)).toBe("credited");
    const first = paid("pi_first", workspace.id, customer, "first-attempt");

    // Jobs spend it down again, and the next refill's answer never comes back.
    await env.DB.prepare(
      "insert into balance_hold (hold_id, request_id, workspace_id, provider, label, amount_micros, state, created_at) values ('h-old', 'r-old', ?, 'mock', 'l', ?, 'active', ?)",
    )
      .bind(workspace.id, 20_000_000, now)
      .run();
    stubStripe({
      "POST /v1/payment_intents": { status: 500, body: { error: { type: "api_error" } } },
    });
    expect(await runAutoTopUp(env, db(), workspace.id, now + 1000)).toBe("error");
    const second = await attemptOf(workspace.id);
    expect(second).not.toBeNull();

    // The first payment's webhook arrives late (or again): it adds nothing and frees nothing.
    let charges = 0;
    stubStripe({
      "/v1/payment_intents/pi_first": first,
      "POST /v1/payment_intents": () => {
        charges += 1;
        return paid("pi_third", workspace.id, customer);
      },
    });
    await deliver("payment_intent.succeeded", first);
    expect(await attemptOf(workspace.id)).toBe(second);
    expect(await runAutoTopUp(env, db(), workspace.id, now + 2000)).toBe("busy");
    expect(charges).toBe(0);
  });

  test("once the lock passes, a charge whose answer was lost is found on Stripe and credited, not charged again", async () => {
    const { workspace, customer } = await withCard("refill-lost");
    stubStripe({
      "POST /v1/payment_intents": { status: 500, body: { error: { type: "api_error" } } },
    });
    const now = Date.now();
    expect(await runAutoTopUp(env, db(), workspace.id, now)).toBe("error");
    const attempt = (await attemptOf(workspace.id))!;

    let charges = 0;
    const calls = stubStripe({
      "GET /v1/payment_intents": list(
        paid("pi_other_attempt", workspace.id, customer, "someone-else"),
        paid("pi_lost", workspace.id, customer, attempt),
      ),
      "POST /v1/payment_intents": () => {
        charges += 1;
        return paid("pi_again", workspace.id, customer);
      },
    });
    expect(await runAutoTopUp(env, db(), workspace.id, now + CHARGE_LOCK_MS + 1)).toBe("credited");
    expect(charges).toBe(0);
    expect(calls[0]!.path).toBe("/v1/payment_intents");
    expect(await credits(workspace.id)).toEqual([
      { amount_micros: 25_000_000, source: "auto_top_up", idempotency_key: "pi_lost" },
    ]);
    expect(await attemptOf(workspace.id)).toBeNull();
  });

  test("once the lock passes, an attempt that never reached Stripe is dropped and charged once", async () => {
    const { workspace, customer } = await withCard("refill-never");
    stubStripe({
      "POST /v1/payment_intents": { status: 500, body: { error: { type: "api_error" } } },
    });
    const now = Date.now();
    expect(await runAutoTopUp(env, db(), workspace.id, now)).toBe("error");

    let charges = 0;
    stubStripe({
      "GET /v1/payment_intents": list(),
      "POST /v1/payment_intents": () => {
        charges += 1;
        return paid(`pi_retry_${charges}`, workspace.id, customer);
      },
    });
    const later = now + CHARGE_LOCK_MS + 1;
    const outcomes = await Promise.all(
      Array.from({ length: 3 }, () => runAutoTopUp(env, db(), workspace.id, later)),
    );
    expect(charges).toBe(1);
    expect(outcomes.filter((o) => o === "credited")).toHaveLength(1);
  });

  test("the webhook never credits an auto top-up for another workspace's customer", async () => {
    const { workspace } = await withCard("refill-webhook-other");
    const intent = paid("pi_other", workspace.id, "cus_someone_else");
    stubStripe({ "/v1/payment_intents/pi_other": intent });
    await deliver("payment_intent.succeeded", intent);
    expect(await credits(workspace.id)).toEqual([]);
  });
});

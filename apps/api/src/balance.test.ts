import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import type { Balance, BalanceCharges } from "@relayrunner/api-types";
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
    expect(balance).toMatchObject({ balanceMicros: 25_000_000, minTopUpUsd: 1, maxTopUpUsd: 500 });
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

  test("refuses amounts outside $1 to $500 before calling Stripe", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "range", "range");
    const calls = stubStripe({});
    for (const amountUsd of [0, -5, 501, 12.5]) {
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
    expect((await testing.call(env, "/balance/charges", member.cookie)).status).toBe(403);
    expect((await testing.call(env, "/balance", admin.cookie)).status).toBe(200);
    expect((await testing.call(env, "/balance/charges", admin.cookie)).status).toBe(200);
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
    expect((await testing.call(off, "/balance/charges", active)).status).toBe(404);
  });
});

describe("GET /api/balance/charges", () => {
  const at = Date.parse("2026-12-15T10:00:00Z");

  /** A receipt for workspace `workspaceId`, and the runner request it paid for unless `orphan`. */
  async function charge(
    workspaceId: string,
    requestId: string,
    minutesLater: number,
    { amountMicros = 5400, jobId = 4242 as number | null, orphan = false } = {},
  ) {
    const created = at + minutesLater * 60_000;
    const statements = [
      env.DB.prepare(
        `insert into receipt (request_id, workspace_id, github_account_id, provider, rate,
          billed_seconds, micros_per_minute, amount_micros, job_id, accepted_at, created_at)
          values (?, ?, 77, 'mock', 'mock-2vcpu-linux', 90, 3600, ?, ?, ?, ?)`,
      ).bind(requestId, workspaceId, amountMicros, jobId, created - 120_000, created),
    ];
    if (!orphan)
      statements.push(
        env.DB.prepare(
          `insert into runner_request (request_id, provider, workspace_id, repository_id, repo,
            run_id, run_attempt, label, cpus, memory_gb, max_runtime_seconds, customer, state,
            requested_at, updated_at)
            values (?, 'mock', ?, 501, 'acme/api', 9001, 2, 'relayrunner-mock-x', 2, 8, 3600,
            'c', 'ended', ?, ?)`,
        ).bind(requestId, workspaceId, created - 180_000, created),
      );
    await env.DB.batch(statements);
  }

  const page = async (cookie: string, before?: string) => {
    const query = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
    const res = await testing.call(env, `/balance/charges${query}`, cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as BalanceCharges;
  };

  test("lists each receipt with its rate, billed time, amount and run, newest first", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "charges",
      "charges",
    );
    const { workspace: other } = await testing.createWorkspace(env, cookie, "other", "other");
    await charge(workspace.id, "req-old", 0, { jobId: null });
    await charge(workspace.id, "req-new", 10);
    await charge(workspace.id, "req-gone", 5, { orphan: true });
    await charge(other.id, "req-other", 20);
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at)
        values (4242, ?, 501, 'acme/api', 9001, 2, 'build', 'job', 'completed', '[]', 'abc', ?, ?, ?)`,
    )
      .bind(workspace.installationId, at, at, at)
      .run();

    const body = await page(active);
    expect(body.next).toBeNull();
    expect(body.charges.map((row) => row.id)).toEqual(["req-new", "req-gone", "req-old"]);
    expect(body.charges[0]).toEqual({
      id: "req-new",
      createdAt: new Date(at + 600_000).toISOString(),
      provider: "mock",
      rate: "mock-2vcpu-linux",
      microsPerMinute: 3600,
      billedSeconds: 90,
      amountMicros: 5400,
      run: {
        repositoryId: 501,
        repository: "acme/api",
        runId: 9001,
        runAttempt: 2,
        jobId: 4242,
        jobName: "build",
      },
    });
    // The run without the job GitHub never named, and no run once the request is gone.
    expect(body.charges[2]!.run).toMatchObject({ runId: 9001, jobId: null });
    expect(body.charges[1]!.run).toBeNull();
  });

  test("pages through a busy workspace without repeating or skipping a charge", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "busy",
      "busy",
    );
    // 30 charges, with two pairs sharing a time so the request id breaks the tie.
    for (let i = 0; i < 30; i++)
      await charge(workspace.id, `req-${String(i).padStart(2, "0")}`, i === 25 ? 24 : i);

    const first = await page(active);
    expect(first.charges).toHaveLength(25);
    expect(first.next).not.toBeNull();
    const second = await page(active, first.next!);
    expect(second.next).toBeNull();
    const ids = [...first.charges, ...second.charges].map((row) => row.id);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    expect(ids[0]).toBe("req-29");
  });

  test("refuses a cursor it didn't write", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "cursor", "cursor");
    for (const before of ["", "yesterday", "12.req;drop", "1.a.b"]) {
      const res = await testing.call(
        env,
        `/balance/charges?before=${encodeURIComponent(before)}`,
        active,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    }
  });

  test("the balance is credits minus charges and can go below zero", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(env, cookie, "neg", "neg");
    await charge(workspace.id, "req-neg", 0, { amountMicros: 12_345 });
    const res = await testing.call(env, "/balance", active);
    expect(((await res.json()) as Balance).balanceMicros).toBe(-12_345);
  });
});

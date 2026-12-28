import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import type { Balance, BalanceLedger } from "@relayrunner/api-types";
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
    expect(balance).toEqual({
      balanceMicros: 25_000_000,
      heldMicros: 0,
      spendableMicros: 25_000_000,
      lowFor: [],
      minTopUpUsd: 1,
      maxTopUpUsd: 500,
      autoTopUp: {
        enabled: false,
        thresholdUsd: 10,
        amountUsd: 25,
        maxThresholdUsd: 1000,
        card: null,
        failure: null,
        monthUsd: 0,
        monthMaxUsd: 1000,
      },
    });
    const ledger = (await (
      await testing.call(env, "/balance/ledger", cookie)
    ).json()) as BalanceLedger;
    expect(ledger).toEqual({
      held: [],
      entries: [
        {
          kind: "top-up",
          id: expect.any(String),
          createdAt: expect.any(String),
          amountMicros: 25_000_000,
          balanceAfterMicros: 25_000_000,
          auto: false,
          granted: false,
          createdBy: { name: user.name, image: user.image ?? null },
        },
      ],
      next: null,
    });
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
    expect(body).toContain("/billing?session_id={CHECKOUT_SESSION_ID}");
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
    expect((await testing.call(env, "/balance/ledger", member.cookie)).status).toBe(403);
    expect((await testing.call(env, "/balance", admin.cookie)).status).toBe(200);
    expect((await testing.call(env, "/balance/ledger", admin.cookie)).status).toBe(200);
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
    expect((await testing.call(off, "/balance/ledger", active)).status).toBe(404);
  });
});

describe("GET /api/balance/ledger", () => {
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
        `insert into provider_listed_price (id, provider, price_key, item, basis, unit,
          price_usd, minimum_seconds, increment_seconds, entry, first_read_at)
          values ('lpr_test', 'mock', 'linux-x64-2cpu-8gib', 'machine', 'fixed', 'machine_minute',
          '0.0036', 60, 1, '{}', 0)
          on conflict do nothing`,
      ),
      env.DB.prepare(
        `insert into receipt (request_id, workspace_id, github_account_id, provider,
          listed_price_id, billed_seconds, micros_per_minute, amount_micros, job_id, accepted_at,
          created_at)
          values (?, ?, 77, 'mock', 'lpr_test', 90, 3600, ?, ?, ?, ?)`,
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

  /** A top-up of `usd` dollars for workspace `workspaceId`, by `userId` unless their account is gone. */
  async function topUp(
    workspaceId: string,
    id: string,
    minutesLater: number,
    usd: number,
    userId: string | null = null,
  ) {
    await env.DB.prepare(
      `insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source,
        idempotency_key, created_by, created_at) values (?, ?, 77, ?, 'stripe', ?, ?, ?)`,
    )
      .bind(id, workspaceId, usd * 1_000_000, `pi_${id}`, userId, at + minutesLater * 60_000)
      .run();
  }

  const page = async (cookie: string, before?: string) => {
    const query = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
    const res = await testing.call(env, `/balance/ledger${query}`, cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as BalanceLedger;
  };

  test("lists top-ups and charges as one list, newest first, with the balance after each", async () => {
    const { cookie, user } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "ledger",
      "ledger",
    );
    const { workspace: other } = await testing.createWorkspace(env, cookie, "other", "other");
    await topUp(workspace.id, "credit-1", 0, 1, user.id);
    await charge(workspace.id, "req-old", 2, { jobId: null });
    await charge(workspace.id, "req-gone", 5, { orphan: true, amountMicros: 2_000_000 });
    await topUp(workspace.id, "credit-2", 8, 5);
    await charge(workspace.id, "req-new", 10, { amountMicros: 36 });
    await charge(other.id, "req-other", 20);
    await topUp(other.id, "credit-other", 20, 50);
    await env.DB.prepare(
      `insert into workflow_job (id, installation_id, repository_id, repository_full_name, run_id,
        run_attempt, name, kind, status, labels, head_sha, github_created_at, created_at, updated_at)
        values (4242, ?, 501, 'acme/api', 9001, 2, 'build', 'job', 'completed', '[]', 'abc', ?, ?, ?)`,
    )
      .bind(workspace.installationId, at, at, at)
      .run();

    const body = await page(active);
    expect(body.next).toBeNull();
    expect(body.entries.map((row) => [row.id, row.amountMicros, row.balanceAfterMicros])).toEqual([
      ["req-new", -36, 3_994_564],
      ["credit-2", 5_000_000, 3_994_600],
      ["req-gone", -2_000_000, -1_005_400],
      ["req-old", -5400, 994_600],
      ["credit-1", 1_000_000, 1_000_000],
    ]);
    // The newest entry's balance is the workspace's balance.
    const balance = (await (await testing.call(env, "/balance", active)).json()) as Balance;
    expect(balance.balanceMicros).toBe(3_994_564);

    expect(body.entries[0]).toEqual({
      kind: "charge",
      id: "req-new",
      createdAt: new Date(at + 600_000).toISOString(),
      amountMicros: -36,
      balanceAfterMicros: 3_994_564,
      provider: "mock",
      machine: "linux-x64-2cpu-8gib",
      microsPerMinute: 3600,
      billedSeconds: 90,
      run: {
        repositoryId: 501,
        repository: "acme/api",
        runId: 9001,
        runAttempt: 2,
        jobId: 4242,
        jobName: "build",
      },
    });
    expect(body.entries[1]).toMatchObject({ kind: "top-up", createdBy: null });
    expect(body.entries[4]).toMatchObject({
      kind: "top-up",
      createdBy: { name: user.name, image: user.image ?? null },
    });
    // No run once the request is gone, and the run without the job GitHub never named.
    expect(body.entries[2]).toMatchObject({ kind: "charge", run: null });
    expect(body.entries[3]).toMatchObject({ kind: "charge", run: { runId: 9001, jobId: null } });
  });

  test("pages through both tables without repeating or skipping an entry, and the balances carry on", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "busy",
      "busy",
    );
    // 40 charges and 12 top-ups, with charges sharing a time, and top-ups sharing a time with
    // charges, at the edges of pages so the kind and id break the ties.
    for (let i = 0; i < 40; i++)
      await charge(workspace.id, `busy-${String(i).padStart(2, "0")}`, i === 25 ? 24 : i, {
        amountMicros: 1000 + i,
      });
    for (let i = 0; i < 12; i++) await topUp(workspace.id, `busy-credit-${i}`, i * 3, 1);

    const pages: BalanceLedger[] = [await page(active)];
    while (pages.at(-1)!.next) pages.push(await page(active, pages.at(-1)!.next!));
    expect(pages.map((p) => p.entries.length)).toEqual([25, 25, 2]);

    const entries = pages.flatMap((p) => p.entries);
    expect(new Set(entries.map((row) => `${row.kind}.${row.id}`)).size).toBe(52);
    // Every entry's balance is the one below it plus its own amount, across page breaks too.
    entries.forEach((row, i) => {
      const below = entries[i + 1]?.balanceAfterMicros ?? 0;
      expect(row.balanceAfterMicros).toBe(below + row.amountMicros);
    });
    const balance = (await (await testing.call(env, "/balance", active)).json()) as Balance;
    expect(entries[0]!.balanceAfterMicros).toBe(balance.balanceMicros);
  });

  test("a charge written while someone pages shows on a fresh first page, not the next one", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "live",
      "live",
    );
    for (let i = 0; i < 30; i++)
      await charge(workspace.id, `live-${String(i).padStart(2, "0")}`, i);
    const first = await page(active);
    await charge(workspace.id, "live-late", 100);

    const second = await page(active, first.next!);
    expect(second.entries.map((row) => row.id)).not.toContain("live-late");
    expect(second.entries).toHaveLength(5);
    expect((await page(active)).entries[0]!.id).toBe("live-late");
  });

  test("an empty ledger", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "empty", "empty");
    expect(await page(active)).toEqual({ held: [], entries: [], next: null });
  });

  test("lists active holds on the first page only, with their run once the runner was asked for", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active, workspace } = await testing.createWorkspace(
      env,
      cookie,
      "held",
      "held",
    );
    for (let i = 0; i < 30; i++)
      await charge(workspace.id, `held-${String(i).padStart(2, "0")}`, i);
    const hold = (requestId: string, minutesLater: number, state = "active") =>
      env.DB.prepare(
        `insert into balance_hold (hold_id, request_id, workspace_id, provider, label, amount_micros,
          state, created_at) values (?, ?, ?, 'mock', 'relayrunner-mock-x', 396000, ?, ?)`,
      ).bind(
        requestId,
        requestId.startsWith("route:") ? null : requestId,
        workspace.id,
        state,
        at + minutesLater * 60_000,
      );
    await env.DB.batch([
      // Asked for a runner: its request names the run.
      hold("held-29", 29),
      // Routed, and GitHub hasn't queued the job yet.
      hold("route:relayrunner-mock-y", 40),
      hold("held-28", 28, "settled"),
      hold("held-27", 27, "released"),
    ]);

    const first = await page(active);
    expect(first.held).toEqual([
      {
        id: "route:relayrunner-mock-y",
        createdAt: new Date(at + 40 * 60_000).toISOString(),
        amountMicros: 396_000,
        provider: "mock",
        run: null,
      },
      {
        id: "held-29",
        createdAt: new Date(at + 29 * 60_000).toISOString(),
        amountMicros: 396_000,
        provider: "mock",
        run: {
          repositoryId: 501,
          repository: "acme/api",
          runId: 9001,
          runAttempt: 2,
          jobId: null,
          jobName: null,
        },
      },
    ]);
    // Holds aren't entries: the running balance leaves them out.
    expect(first.entries[0]!.balanceAfterMicros).toBe(-30 * 5400);
    expect((await page(active, first.next!)).held).toEqual([]);
  });

  test("refuses a cursor it didn't write", async () => {
    const { cookie } = await testing.signIn(env);
    const { cookie: active } = await testing.createWorkspace(env, cookie, "cursor", "cursor");
    for (const before of ["", "yesterday", "12.req", "12.charge.req;drop", "1.refund.a"]) {
      const res = await testing.call(
        env,
        `/balance/ledger?before=${encodeURIComponent(before)}`,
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
    expect((await page(active)).entries[0]!.balanceAfterMicros).toBe(-12_345);
  });
});

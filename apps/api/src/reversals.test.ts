import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { STRIPE_API_VERSION, stripeClient, webhookCrypto } from "@relayrunner/billing";
import type { BalanceLedger } from "@relayrunner/api-types";
import { app } from "./app.ts";
import { balanceMicros } from "./balance.ts";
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

/** Answers Stripe API calls by path start, longest match first. */
function stubStripe(routes: Record<string, unknown>) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const match = Object.keys(routes)
      .filter((key) => path.startsWith(key))
      .sort((a, b) => b.length - a.length)[0];
    return match
      ? Response.json(routes[match])
      : Response.json({ error: { message: `no stub for ${path}` } }, { status: 404 });
  });
}

let events = 0;
async function deliver(type: string, object: object) {
  const payload = JSON.stringify({
    id: `evt_reversal_${++events}`,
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
  const res = await app.request(
    "/api/stripe/webhook",
    { method: "POST", body: payload, headers: { "stripe-signature": signature } },
    env,
  );
  expect(res.status).toBe(200);
}

/** A workspace with a Stripe customer, a $20 top-up paid by `pi`, and auto top-up on. */
async function toppedUp(slug: string) {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, slug, slug);
  const customer = `cus_${slug}`;
  const pi = `pi_${slug}`;
  await env.DB.batch([
    env.DB.prepare(
      "insert into workspace_billing (workspace_id, stripe_customer_id, updated_at) values (?, ?, ?)",
    ).bind(workspace.id, customer, Date.now()),
    env.DB.prepare(
      "insert into balance_credit (id, workspace_id, github_account_id, amount_micros, source, idempotency_key, stripe_payment_intent_id, stripe_customer_id, created_at) values (?, ?, 1, 20000000, 'stripe', ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), workspace.id, pi, pi, customer, Date.now() - 1_000),
    env.DB.prepare(
      "insert into auto_top_up (workspace_id, enabled, threshold_cents, amount_cents, payment_method_id, updated_at) values (?, true, 1000, 2500, 'pm_1', ?)",
    ).bind(workspace.id, Date.now()),
  ]);
  return { cookie, workspaceId: workspace.id, customer, pi };
}

const adjustments = (workspaceId: string) =>
  env.DB.prepare(
    "select amount_micros, reason, idempotency_key from balance_adjustment where workspace_id = ? order by created_at",
  )
    .bind(workspaceId)
    .all()
    .then((result) => result.results);

const autoTopUp = (workspaceId: string) =>
  env.DB.prepare("select enabled, failure from auto_top_up where workspace_id = ?")
    .bind(workspaceId)
    .first();

const balance = (workspaceId: string) => balanceMicros(createDb(env.DB), workspaceId);

const refunds = (...data: object[]) => ({
  object: "list",
  data,
  has_more: false,
  url: "/v1/refunds",
});
const refund = (id: string, amount: number, status = "succeeded") => ({
  id,
  object: "refund",
  amount,
  status,
});
const charge = (id: string, pi: string, customer: string) => ({
  id,
  object: "charge",
  payment_intent: pi,
  customer,
});

describe("refunds", () => {
  test("a top-up's refund comes off the balance once and turns auto top-up off", async () => {
    const { workspaceId, customer, pi } = await toppedUp("refund-full");
    stubStripe({ "/v1/refunds": refunds(refund("re_full", 2000)) });
    await deliver("charge.refunded", charge("ch_full", pi, customer));
    await deliver("charge.refunded", charge("ch_full", pi, customer));

    expect(await adjustments(workspaceId)).toEqual([
      { amount_micros: -20_000_000, reason: "refund", idempotency_key: "re_full" },
    ]);
    expect(await balance(workspaceId)).toBe(0);
    expect(await autoTopUp(workspaceId)).toEqual({ enabled: 0, failure: "reversed" });
  });

  test("each partial refund comes off once, even money already spent", async () => {
    const { workspaceId, customer, pi } = await toppedUp("refund-partial");
    await env.DB.prepare(
      "insert into receipt (request_id, workspace_id, github_account_id, provider, billed_seconds, micros_per_minute, amount_micros, accepted_at, created_at) values (?, ?, 1, 'mock', 60, 15000000, 15000000, ?, ?)",
    )
      .bind(crypto.randomUUID(), workspaceId, Date.now(), Date.now())
      .run();
    stubStripe({ "/v1/refunds": refunds(refund("re_a", 500)) });
    await deliver("charge.refunded", charge("ch_partial", pi, customer));
    stubStripe({
      "/v1/refunds": refunds(
        refund("re_b", 1500),
        refund("re_a", 500),
        refund("re_c", 100, "failed"),
      ),
    });
    await deliver("charge.refunded", charge("ch_partial", pi, customer));

    expect((await adjustments(workspaceId)).map((row) => row.idempotency_key)).toEqual([
      "re_a",
      "re_b",
    ]);
    // $20 paid, $15 spent, $20 refunded.
    expect(await balance(workspaceId)).toBe(-15_000_000);
  });

  test("a plan payment's refund leaves the balance alone", async () => {
    const { workspaceId, customer } = await toppedUp("refund-plan");
    stubStripe({ "/v1/refunds": refunds(refund("re_plan", 2500)) });
    await deliver("charge.refunded", charge("ch_plan", "pi_invoice", customer));

    expect(await adjustments(workspaceId)).toEqual([]);
    expect(await balance(workspaceId)).toBe(20_000_000);
    expect(await autoTopUp(workspaceId)).toEqual({ enabled: 1, failure: null });
  });
});

describe("disputes", () => {
  const dispute = (id: string, pi: string, status: string, amount = 2000) => ({
    id,
    object: "dispute",
    charge: `ch_${id}`,
    payment_intent: pi,
    amount,
    status,
    evidence_details: { due_by: 1767225600 },
  });

  test("a dispute takes a top-up off, and winning puts it back once", async () => {
    const { cookie, workspaceId, customer, pi } = await toppedUp("dispute-won");
    const opened = dispute("dp_won", pi, "needs_response");
    stubStripe({
      "/v1/disputes/dp_won": opened,
      "/v1/charges/ch_dp_won": charge("ch_dp_won", pi, customer),
    });
    await deliver("charge.dispute.created", opened);
    expect(await balance(workspaceId)).toBe(0);
    expect(await autoTopUp(workspaceId)).toEqual({ enabled: 0, failure: "reversed" });

    stubStripe({
      "/v1/disputes/dp_won": { ...opened, status: "won" },
      "/v1/charges/ch_dp_won": charge("ch_dp_won", pi, customer),
    });
    await deliver("charge.dispute.closed", opened);
    await deliver("charge.dispute.closed", opened);
    expect((await adjustments(workspaceId)).map((row) => row.reason)).toEqual([
      "dispute",
      "dispute_won",
    ]);
    expect(await balance(workspaceId)).toBe(20_000_000);

    const ledger = (await (
      await testing.call(env, "/balance/ledger", cookie)
    ).json()) as BalanceLedger;
    expect(ledger.entries.map((entry) => [entry.kind, entry.amountMicros])).toEqual([
      ["adjustment", 20_000_000],
      ["adjustment", -20_000_000],
      ["top-up", 20_000_000],
    ]);
    expect(ledger.entries.map((entry) => entry.balanceAfterMicros)).toEqual([
      20_000_000, 0, 20_000_000,
    ]);
  });

  test("a lost dispute stays off, and an inquiry takes nothing", async () => {
    const { workspaceId, customer, pi } = await toppedUp("dispute-lost");
    const opened = dispute("dp_lost", pi, "needs_response", 500);
    stubStripe({
      "/v1/disputes/dp_lost": { ...opened, status: "lost" },
      "/v1/disputes/dp_inquiry": dispute("dp_inquiry", pi, "warning_needs_response"),
      "/v1/charges/": charge("ch_x", pi, customer),
    });
    await deliver("charge.dispute.created", dispute("dp_inquiry", pi, "warning_needs_response"));
    expect(await adjustments(workspaceId)).toEqual([]);

    stubStripe({
      "/v1/disputes/dp_lost": opened,
      "/v1/charges/": charge("ch_x", pi, customer),
    });
    await deliver("charge.dispute.created", opened);
    stubStripe({
      "/v1/disputes/dp_lost": { ...opened, status: "lost" },
      "/v1/charges/": charge("ch_x", pi, customer),
    });
    await deliver("charge.dispute.closed", opened);
    expect((await adjustments(workspaceId)).map((row) => row.reason)).toEqual(["dispute"]);
    expect(await balance(workspaceId)).toBe(15_000_000);
  });

  test("an inquiry that escalates comes off once and turns auto top-up off", async () => {
    const { workspaceId, customer, pi } = await toppedUp("dispute-escalated");
    const inquiry = dispute("dp_esc", pi, "warning_needs_response");
    const escalated = { ...inquiry, status: "needs_response" };
    const routes = { "/v1/charges/": charge("ch_dp_esc", pi, customer) };
    stubStripe({ ...routes, "/v1/disputes/dp_esc": inquiry });
    await deliver("charge.dispute.created", inquiry);
    stubStripe({ ...routes, "/v1/disputes/dp_esc": escalated });
    await deliver("charge.dispute.funds_withdrawn", escalated);
    await deliver("charge.dispute.funds_withdrawn", escalated);

    expect((await adjustments(workspaceId)).map((row) => row.reason)).toEqual(["dispute"]);
    expect(await balance(workspaceId)).toBe(0);
    expect(await autoTopUp(workspaceId)).toEqual({ enabled: 0, failure: "reversed" });
  });

  test("a dispute that closes lost with nothing taken yet comes off", async () => {
    const { workspaceId, customer, pi } = await toppedUp("dispute-closed-lost");
    const lost = dispute("dp_late", pi, "lost");
    stubStripe({
      "/v1/disputes/dp_late": lost,
      "/v1/charges/": charge("ch_dp_late", pi, customer),
    });
    await deliver("charge.dispute.closed", lost);

    expect(await balance(workspaceId)).toBe(0);
    expect(await autoTopUp(workspaceId)).toEqual({ enabled: 0, failure: "reversed" });
  });

  test("a won dispute whose created event arrives after closed leaves the balance whole", async () => {
    const { workspaceId, customer, pi } = await toppedUp("dispute-reordered");
    const won = dispute("dp_reordered", pi, "won");
    stubStripe({
      "/v1/disputes/dp_reordered": won,
      "/v1/charges/": charge("ch_dp_reordered", pi, customer),
    });
    await deliver("charge.dispute.closed", won);
    await deliver("charge.dispute.created", won);

    expect(await balance(workspaceId)).toBe(20_000_000);
  });
});

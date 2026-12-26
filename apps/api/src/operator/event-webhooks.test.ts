import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import {
  FEEDBACK_EVENT,
  deliverWebhookEvents,
  queueFeedbackDeliveries,
  signWebhook,
  subscribeWebhook,
  unsubscribeWebhook,
} from "./event-webhooks.ts";
import { feedbackCursor } from "./feedback-events.ts";
import { hmacKey } from "../hmac.ts";

let env: Env;
beforeAll(async () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));
  env = await testing.createTestEnv({ env: { PROVIDER_TOKEN_KEY: { get: async () => key } } });
});

const SECRET_BYTES = new Uint8Array(32).fill(7);
const SECRET = `whsec_${btoa(String.fromCharCode(...SECRET_BYTES))}`;
const URL_A = "https://hooks.example.com/relay";

interface Posted {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
  raw: string;
}

/** A webhook endpoint that echoes challenges and answers events with `status()`. */
function endpoint(status: () => number = () => 200) {
  const posts: Posted[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body);
    const body = JSON.parse(raw) as Record<string, unknown>;
    posts.push({ url: String(input), headers: new Headers(init?.headers), body, raw });
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    return new Response(null, { status: status() });
  }) as typeof fetch;
  return { posts, fetcher };
}

async function addFeedback(id: string, userId: string, at: number, source = "dashboard") {
  await env.DB.prepare(
    `insert into feedback (id, user_id, category, summary, source, created_at)
     values (?, ?, 'idea', ?, ?, ?)`,
  )
    .bind(id, userId, `summary ${id}`, source, at)
    .run();
}

const input = (overrides: Partial<Parameters<typeof subscribeWebhook>[3]> = {}) => ({
  name: FEEDBACK_EVENT,
  arguments: {},
  url: URL_A,
  secret: SECRET,
  cursor: null,
  ...overrides,
});

describe("feedback event webhooks", () => {
  test("verifies once, delivers signed events in order, and keeps the cursor safe", async () => {
    const db = createDb(env.DB);
    const op = await testing.signInOperator(env);
    const person = await testing.signIn(env);
    const hook = endpoint();
    const now = Date.parse("2031-01-01T00:00:00Z");

    const created = await subscribeWebhook(env, db, op.user.id, input(), hook.fetcher, now);
    expect(created).toMatchObject({ truncated: false, refreshBefore: "2031-01-01T01:00:00.000Z" });
    expect(created.id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(created).not.toHaveProperty("deliveryStatus");
    expect(hook.posts).toHaveLength(1);
    expect(hook.posts[0]!.body.type).toBe("verification");
    expect(hook.posts[0]!.headers.get("x-mcp-subscription-id")).toBe(created.id);

    // The same key refreshes the same subscription, with no second challenge.
    const refreshed = await subscribeWebhook(
      env,
      db,
      op.user.id,
      input({ ttlMs: 10 }),
      hook.fetcher,
      now,
    );
    expect(refreshed).toMatchObject({
      id: created.id,
      cursor: created.cursor,
      refreshBefore: "2031-01-01T00:05:00.000Z",
      deliveryStatus: { active: true, lastDeliveryAt: null, lastError: null },
    });
    // Other arguments are another subscription, still without a challenge for the same URL.
    const agentOnly = await subscribeWebhook(
      env,
      db,
      op.user.id,
      input({ arguments: { source: "agent" } }),
      hook.fetcher,
      now,
    );
    expect(agentOnly.id).not.toBe(created.id);
    expect(hook.posts).toHaveLength(1);

    await addFeedback("wh-1", person.user.id, now + 1000);
    await addFeedback("wh-op", op.user.id, now + 1500);
    await addFeedback("wh-2", person.user.id, now + 2000, "agent");

    expect(await deliverWebhookEvents(env, db, created.id, 1, hook.fetcher, now + 3000)).toBe(
      "done",
    );
    const events = hook.posts.slice(1);
    expect(events.map((post) => post.body.eventId)).toEqual(["wh-1", "wh-2"]);
    const [first] = events;
    expect(first!.body).toMatchObject({
      name: FEEDBACK_EVENT,
      data: { id: "wh-1", summary: "summary wh-1", source: "dashboard" },
      cursor: feedbackCursor({ at: now + 1000, id: "wh-1" }),
    });
    const id = first!.headers.get("webhook-id")!;
    expect(id).toMatch(/^msg_[0-9a-f]{32}$/);
    const timestamp = Number(first!.headers.get("webhook-timestamp"));
    expect(first!.headers.get("webhook-signature")).toBe(
      await signWebhook(await hmacKey(SECRET_BYTES), id, timestamp, first!.raw),
    );

    // Nothing new, nothing sent.
    await deliverWebhookEvents(env, db, created.id, 1, hook.fetcher, now + 4000);
    expect(hook.posts).toHaveLength(3);
    // The agent-only subscription gets only the agent's feedback.
    await deliverWebhookEvents(env, db, agentOnly.id, 1, hook.fetcher, now + 4000);
    expect(hook.posts.slice(3).map((post) => post.body.eventId)).toEqual(["wh-2"]);

    await unsubscribeWebhook(db, op.user.id, input());
    await unsubscribeWebhook(db, op.user.id, input({ arguments: { source: "agent" } }));
  });

  test("retries a failing endpoint, then pauses until the client refreshes", async () => {
    const db = createDb(env.DB);
    const op = await testing.signInOperator(env);
    const person = await testing.signIn(env);
    let status = 200;
    const hook = endpoint(() => status);
    const now = Date.parse("2032-01-01T00:00:00Z");
    const { id, cursor } = await subscribeWebhook(env, db, op.user.id, input(), hook.fetcher, now);
    await addFeedback("fail-1", person.user.id, now + 1000);

    status = 503;
    expect(await deliverWebhookEvents(env, db, id, 1, hook.fetcher, now + 2000)).toBe("retry");
    expect(await deliverWebhookEvents(env, db, id, 5, hook.fetcher, now + 3000)).toBe("done");
    const [row] = await db
      .select()
      .from(schema.opsEventSubscription)
      .where(eq(schema.opsEventSubscription.id, id));
    expect(row).toMatchObject({ lastError: "http_5xx", cursor });
    expect(row!.failedSince).not.toBeNull();
    // Paused: new feedback isn't queued for it, and a delivery does nothing.
    const posts = hook.posts.length;
    await deliverWebhookEvents(env, db, id, 1, hook.fetcher, now + 4000);
    expect(hook.posts).toHaveLength(posts);

    // The refresh reports the pause, resumes, and replays from the client's cursor.
    status = 200;
    const refreshed = await subscribeWebhook(
      env,
      db,
      op.user.id,
      input({ cursor }),
      hook.fetcher,
      now + 5000,
    );
    expect(refreshed.deliveryStatus).toMatchObject({ active: false, lastError: "http_5xx" });
    await deliverWebhookEvents(env, db, id, 1, hook.fetcher, now + 6000);
    expect(hook.posts.at(-1)!.body.eventId).toBe("fail-1");
    await unsubscribeWebhook(db, op.user.id, input());
  });

  test("refuses bad secrets, private URLs and endpoints that don't echo", async () => {
    const db = createDb(env.DB);
    const op = await testing.signInOperator(env);
    const hook = endpoint();
    const subscribe = (overrides: Parameters<typeof input>[0], fetcher = hook.fetcher) =>
      subscribeWebhook(env, db, op.user.id, input(overrides), fetcher);
    await expect(subscribe({ secret: "whsec_c2hvcnQ=" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(subscribe({ url: "http://hooks.example.com/x" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(subscribe({ url: "https://10.0.0.1/x" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(subscribe({ cursor: "nope" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    const silent = (async () => new Response("{}")) as unknown as typeof fetch;
    await expect(subscribe({}, silent)).rejects.toMatchObject({
      code: "EVENT_WEBHOOK_UNREACHABLE",
      details: { reason: "challenge_failed" },
    });
    expect(hook.posts).toHaveLength(0);
  });

  test("ends the subscription when its operator loses the role", async () => {
    const db = createDb(env.DB);
    const op = await testing.signInOperator(env);
    const hook = endpoint();
    const { id } = await subscribeWebhook(env, db, op.user.id, input(), hook.fetcher);
    await env.DB.prepare('update "user" set role = null where id = ?').bind(op.user.id).run();
    await queueFeedbackDeliveries(db);
    expect(await deliverWebhookEvents(env, db, id, 1, hook.fetcher)).toBe("done");
    expect(hook.posts.at(-1)!.body).toMatchObject({
      type: "terminated",
      error: { code: -32024 },
    });
    expect(hook.posts.at(-1)!.headers.get("webhook-id")).toMatch(/^msg_terminated_/);
    const left = await db.select().from(schema.opsEventSubscription);
    expect(left.find((row) => row.id === id)).toBeUndefined();
  });
});

/**
 * Webhook delivery for the operator MCP server's events (MCP Events extension, `events/subscribe`;
 * apps/ops/src/events.ts). An operator's client registers an https URL and its own `whsec_`
 * secret; each new piece of feedback is POSTed there, signed the Standard Webhooks way.
 *
 * - A subscription is keyed by (operator, url, name, arguments): its id is derived from them, so
 *   subscribing again refreshes the same row. It lasts until refresh_before (1 hour by default, a
 *   day at most), so a client that goes away stops receiving without unsubscribing.
 * - Before the first delivery to a URL, the endpoint must echo a signed challenge, once per
 *   (operator, url).
 * - Saving feedback queues one `event_delivery` message per live subscription on the
 *   operator-pings queue. The consumer POSTs every event after the subscription's cursor, in
 *   order, moving the cursor as each is acknowledged, so the cursor in a payload is always safe to
 *   keep. A failed POST retries with the queue's backoff; after about 15 minutes of failures,
 *   delivery pauses until the client's next refresh, which replays from the client's cursor.
 * - An operator who lost the role gets a `terminated` envelope, and the subscription is deleted.
 *
 * Workers can't reach private addresses, and endpointProblem turns away IP literals, local names
 * and RelayRunner itself. Redirects aren't followed.
 */
import { AppError } from "@relayrunner/errors";
import { and, count, eq, gte, isNotNull, isNull, lt } from "drizzle-orm";
import { base64, fromBase64 } from "../base64url.ts";
import { canonicalJson } from "../canonical-json.ts";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { sha256Hex } from "../machines/machines.ts";
import { openToken, sealToken } from "../providers/connections/provider-tokens.ts";
import { endpointProblem, instanceHosts } from "../telemetry/settings.ts";
import { hmacKey, hmacSign, timingSafeEqual } from "../hmac.ts";
import { log } from "../log.ts";
import {
  feedbackCursor,
  feedbackEvents,
  feedbackStart,
  parseFeedbackCursor,
} from "./feedback-events.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";

export const FEEDBACK_EVENT = "feedback.received";

const TTL = { min: 5 * 60_000, default: 60 * 60_000, max: 24 * 60 * 60_000 };
// Live subscriptions an operator can hold at once.
const MAX_SUBSCRIPTIONS = 20;
// The queue retries a failed delivery after 30s, 1, 2, 4 and 8 minutes (queue-retry.ts): after
// this many attempts, about 15 minutes in, delivery pauses until the client refreshes.
const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 5_000;
// The `terminated` envelope's error, from the extension's codes.
const FORBIDDEN = -32024;

type Arguments = { source?: (typeof schema.feedback.source.enumValues)[number] };

export interface SubscribeInput {
  name: string;
  arguments: Arguments;
  url: string;
  secret: string;
  cursor: string | null;
  maxAgeMs?: number;
  // Null asks for no expiry, which isn't granted: it gets the longest TTL.
  ttlMs?: number | null;
}

/** Why a delivery or challenge failed, as the extension's categories. Never the endpoint's answer. */
export type DeliveryError =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx"
  | "challenge_failed";

/** The secret's bytes, or null when it isn't `whsec_` and base64 of 24 to 64 bytes. */
export function secretBytes(secret: string) {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = fromBase64(match[1]!);
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** The subscription's id: stable for (operator, url, name, arguments), and not a secret. */
export async function subscriptionId(
  operatorId: string,
  url: string,
  name: string,
  args: Arguments,
) {
  return `sub_${(await sha256Hex(canonicalJson([operatorId, url, name, args]))).slice(0, 24)}`;
}

/** Standard Webhooks `v1,` signature over `id.timestamp.body`, with hmacKey(secret bytes). */
export async function signWebhook(key: CryptoKey, id: string, timestamp: number, body: string) {
  return `v1,${base64(await hmacSign(key, `${id}.${timestamp}.${body}`))}`;
}

// `purpose` for sealing a subscription's secret, and the prefix of its webhook-ids' HMAC input.
const scope = (subscription: string) => `ops-event:${subscription}`;

// The webhook-id for one event on one subscription: the same on every retry, and unguessable from
// the event's id. `key` is hmacKey(BETTER_AUTH_SECRET).
async function messageId(key: CryptoKey, subscription: string, feedbackId: string) {
  const mac = await hmacSign(key, `${scope(subscription)}:${feedbackId}`);
  return `msg_${Array.from(mac.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const controlId = (type: string) => `msg_${type}_${crypto.randomUUID().replaceAll("-", "")}`;

type Posted =
  | { ok: true; response: Response }
  | { ok: false; error: DeliveryError; final: boolean };

/** POSTs a signed body. `final` failures (410, 413) aren't worth retrying. */
async function postSigned(
  url: string,
  key: CryptoKey,
  subscription: string,
  id: string,
  body: string,
  fetcher: typeof fetch,
): Promise<Posted> {
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(key, id, timestamp, body),
        "x-mcp-subscription-id": subscription,
      },
      body,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return {
      ok: false,
      error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused",
      final: false,
    };
  }
  if (response.status >= 200 && response.status < 300) return { ok: true, response };
  await response.body?.cancel();
  // A redirect isn't followed, and counts with the 4xx answers.
  return {
    ok: false,
    error: response.status >= 500 ? "http_5xx" : "http_4xx",
    final: response.status === 410 || response.status === 413,
  };
}

/**
 * Sends the verification envelope, and answers when the endpoint echoed the challenge. Throws
 * EVENT_WEBHOOK_UNREACHABLE, with the failure's category, when it didn't.
 */
async function verifyOrThrow(
  url: string,
  key: CryptoKey,
  subscription: string,
  fetcher: typeof fetch,
  now: number,
) {
  const challenge = crypto.randomUUID();
  const posted = await postSigned(
    url,
    key,
    subscription,
    controlId("verification"),
    JSON.stringify({ type: "verification", challenge }),
    fetcher,
  );
  let reason: DeliveryError | null = posted.ok ? null : posted.error;
  if (posted.ok) {
    const echoed = (await posted.response.json().catch(() => null)) as {
      challenge?: unknown;
    } | null;
    if (typeof echoed?.challenge !== "string" || !timingSafeEqual(echoed.challenge, challenge))
      reason = "challenge_failed";
  }
  if (reason) throw new AppError("EVENT_WEBHOOK_UNREACHABLE", { details: { reason } });
  return new Date(now);
}

/**
 * Creates or refreshes an operator's webhook subscription (events/subscribe). Returns the id, the
 * granted expiry, the cursor delivered through and, on a refresh, how delivery has gone.
 */
export async function subscribeWebhook(
  env: Env,
  db: Db,
  operatorId: string,
  input: SubscribeInput,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
) {
  const sub = schema.opsEventSubscription;
  const problem = endpointProblem(input.url, "in the secret", instanceHosts(env));
  if (problem) throw new AppError("INVALID_REQUEST", { message: problem });
  const secret = secretBytes(input.secret);
  if (!secret)
    throw new AppError("INVALID_REQUEST", {
      message: "The secret must be whsec_ and the base64 of 24 to 64 random bytes.",
    });
  const after = input.cursor === null ? null : parseFeedbackCursor(input.cursor);
  if (input.cursor !== null && !after)
    throw new AppError("INVALID_REQUEST", { message: "That cursor isn't valid." });

  const id = await subscriptionId(operatorId, input.url, input.name, input.arguments);
  // Expired subscriptions are forgotten here, rather than on a schedule.
  await db.delete(sub).where(lt(sub.refreshBefore, new Date(now)));
  const [existing] = await db.select().from(sub).where(eq(sub.id, id)).limit(1);
  if (!existing) {
    const [held] = await db.select({ n: count() }).from(sub).where(eq(sub.operatorId, operatorId));
    if ((held?.n ?? 0) >= MAX_SUBSCRIPTIONS) throw new AppError("EVENT_SUBSCRIPTION_LIMIT");
  }

  // One handshake per (operator, url), whatever the arguments.
  const verifiedAt =
    existing?.verifiedAt ??
    (
      await db
        .select({ at: sub.verifiedAt })
        .from(sub)
        .where(
          and(eq(sub.operatorId, operatorId), eq(sub.url, input.url), isNotNull(sub.verifiedAt)),
        )
        .limit(1)
    )[0]?.at ??
    (await verifyOrThrow(input.url, await hmacKey(secret), id, fetcher, now));

  // A live subscription keeps delivering from where it is. A new one, or one that paused after
  // failures, starts from the client's cursor.
  const resume = !existing || existing.failedSince !== null;
  const start = resume ? await feedbackStart(db, after, input.maxAgeMs, now) : null;
  const cursor = start ? feedbackCursor(start.position) : existing!.cursor;
  const ttl =
    input.ttlMs === null
      ? TTL.max
      : Math.min(Math.max(input.ttlMs ?? TTL.default, TTL.min), TTL.max);
  const refreshBefore = new Date(now + ttl);
  const values = {
    secret: await sealToken(env, operatorId, scope(id), input.secret),
    cursor,
    refreshBefore,
    verifiedAt,
    failedSince: null,
  };
  await db
    .insert(sub)
    .values({
      id,
      operatorId,
      name: input.name,
      arguments: canonicalJson(input.arguments),
      url: input.url,
      createdAt: new Date(now),
      ...values,
    })
    .onConflictDoUpdate({ target: sub.id, set: values });
  // Replay what the client missed, if anything.
  if (start && input.cursor !== null) await queueDelivery(id);

  return {
    id,
    refreshBefore: refreshBefore.toISOString(),
    cursor,
    truncated: start?.truncated ?? false,
    ...(existing && {
      deliveryStatus: {
        active: existing.failedSince === null,
        lastDeliveryAt: existing.lastDeliveryAt?.toISOString() ?? null,
        lastError: existing.lastError,
        ...(existing.failedSince && { failedSince: existing.failedSince.toISOString() }),
      },
    }),
  };
}

/** Ends an operator's subscription now (events/unsubscribe). Nothing to end is fine too. */
export async function unsubscribeWebhook(
  db: Db,
  operatorId: string,
  input: { name: string; arguments: Arguments; url: string },
) {
  const id = await subscriptionId(operatorId, input.url, input.name, input.arguments);
  const sub = schema.opsEventSubscription;
  await db.delete(sub).where(and(eq(sub.id, id), eq(sub.operatorId, operatorId)));
}

const queueDelivery = (subscriptionId: string) =>
  enqueueOperatorPing({ kind: "event_delivery", subscriptionId });

/**
 * Queues a delivery to every live, unpaused feedback subscription: new feedback just arrived. Never
 * throws, so it can't fail saving the feedback.
 */
export async function queueFeedbackDeliveries(db: Db, now = Date.now()) {
  const sub = schema.opsEventSubscription;
  const live = await db
    .select({ id: sub.id })
    .from(sub)
    .where(
      and(
        eq(sub.name, FEEDBACK_EVENT),
        gte(sub.refreshBefore, new Date(now)),
        isNull(sub.failedSince),
      ),
    )
    .catch((error: unknown) => {
      log.error("operator.event_subscriptions_unread", "event subscriptions not read", { error });
      return [];
    });
  await Promise.all(live.map((row) => queueDelivery(row.id)));
}

/**
 * Delivers a subscription's events after its cursor, oldest first. "retry" when a POST failed and
 * the queue should try again; "done" otherwise, including when delivery just paused.
 */
export async function deliverWebhookEvents(
  env: Env,
  db: Db,
  subscription: string,
  attempts: number,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<"done" | "retry"> {
  const sub = schema.opsEventSubscription;
  const [found] = await db
    .select({ row: sub, role: schema.user.role })
    .from(sub)
    .innerJoin(schema.user, eq(schema.user.id, sub.operatorId))
    .where(eq(sub.id, subscription))
    .limit(1);
  if (!found) return "done";
  const { row, role } = found;
  if (row.refreshBefore.getTime() < now || row.failedSince) return "done";
  const key = await hmacKey(
    secretBytes(await openToken(env, row.operatorId, scope(row.id), row.secret))!,
  );

  if (role !== "operator") {
    await postSigned(
      row.url,
      key,
      row.id,
      controlId("terminated"),
      JSON.stringify({
        type: "terminated",
        error: { code: FORBIDDEN, message: "Forbidden", data: { reason: "Not an operator" } },
      }),
      fetcher,
    );
    await db.delete(sub).where(eq(sub.id, row.id));
    return "done";
  }

  const args = JSON.parse(row.arguments) as Arguments;
  const idKey = await hmacKey(env.BETTER_AUTH_SECRET);
  let cursor = row.cursor;
  for (;;) {
    const page = await feedbackEvents(env, db, {
      after: parseFeedbackCursor(cursor),
      source: args.source,
      limit: 20,
      now,
    });
    for (const { cursor: next, id, at, ...data } of page.events) {
      // Every event before this one was acknowledged or given up on, so its own position is safe
      // for the client to keep.
      const body = JSON.stringify({
        eventId: id,
        name: FEEDBACK_EVENT,
        timestamp: at,
        data: { id, ...data },
        cursor: next,
      });
      const posted = await postSigned(
        row.url,
        key,
        row.id,
        await messageId(idKey, row.id, id),
        body,
        fetcher,
      );
      if (!posted.ok && !posted.final) {
        if (attempts < MAX_ATTEMPTS) {
          await db.update(sub).set({ lastError: posted.error }).where(eq(sub.id, row.id));
          return "retry";
        }
        await db
          .update(sub)
          .set({ lastError: posted.error, failedSince: new Date(now) })
          .where(eq(sub.id, row.id));
        log.warn("operator.event_webhook_paused", "event webhook delivery paused", {
          subscription: row.id,
          error: posted.error,
        });
        return "done";
      }
      // Moves only from where this run read it: another run that got further wins.
      const moved = await db
        .update(sub)
        .set({
          cursor: next,
          lastError: posted.ok ? null : posted.error,
          ...(posted.ok && { lastDeliveryAt: new Date(now) }),
        })
        .where(and(eq(sub.id, row.id), eq(sub.cursor, cursor)))
        .returning({ id: sub.id });
      if (moved.length === 0) return "done";
      cursor = next;
    }
    if (!page.hasMore) return "done";
  }
}

/**
 * Runs webhook batches near the database. Cloudflare runs a queue's consumer wherever it likes, often
 * on the other side of the country from the database, and a delivery waits for it several times in a
 * row. `placement` in wrangler.jsonc only moves requests to the Worker's `fetch`, so the consumer
 * sends each batch to its own Worker as a request, and the answer says which messages to retry.
 *
 * A pick's PickRunner benefits too: a new Durable Object starts near the code that first calls it.
 *
 * routes/internal.ts answers the request.
 */
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import type { Env } from "../env.ts";
import { hmacKey, hmacSign } from "../hmac.ts";
import { log } from "../log.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { withTimeLimit } from "../time-limit.ts";
import { base64url } from "../base64url.ts";

export const SIGNATURE = "x-relayrunner-signature";

// Well over what the slowest delivery may take (PROCESS_LIMIT_MS in webhook-queue.ts), as they run
// side by side, with time for a slow database before and after.
const HANDOFF_LIMIT_MS = 120_000;

export type Delivery = Pick<Message<WebhookMessage>, "body" | "attempts">;
/** What to do with a message: `null` acks it. */
export type Outcome = QueueRetryOptions | null;
/** The request's body. With `sentAt`, a copy of it can't be sent again later. */
export interface Handoff {
  sentAt: number;
  deliveries: Delivery[];
}

export const signBatch = async (env: Env, body: string) =>
  base64url(await hmacSign(await hmacKey(env.BETTER_AUTH_SECRET), `webhook-batch:${body}`));

/**
 * Has the batch processed near the database, then acks or retries its messages. False when that
 * didn't work, with no message settled: process it here then. Some may have been processed already,
 * which is safe, as with any webhook delivered twice. A batch that got no answer in time is retried
 * instead, so it doesn't hold the queue even longer.
 */
export async function handOffWebhooks(batch: MessageBatch<WebhookMessage>, env: Env) {
  const { SELF } = env;
  if (!SELF) return false;
  const deliveries = batch.messages.map(({ body, attempts }): Delivery => ({ body, attempts }));
  let limit: AbortSignal | undefined;
  try {
    const body = JSON.stringify({ sentAt: Date.now(), deliveries } satisfies Handoff);
    const signature = await signBatch(env, body);
    const outcomes = await withTimeLimit(HANDOFF_LIMIT_MS, "the webhook batch", async (signal) => {
      limit = signal;
      const response = await SELF.fetch("https://relayrunner-api/api/internal/webhook-batch", {
        method: "POST",
        headers: { [SIGNATURE]: signature },
        body,
        signal,
      });
      // Such as a 404 from a version without this path, while a deploy rolls out.
      if (!response.ok) throw new Error(`the webhook batch was answered with ${response.status}`);
      return (await response.json()) as Outcome[];
    });
    if (outcomes.length !== deliveries.length)
      throw new Error("the webhook batch's answer doesn't cover every message");
    batch.messages.forEach((msg, i) => {
      const retry = outcomes[i];
      if (retry) msg.retry(retry);
      else msg.ack();
    });
    return true;
  } catch (error) {
    log.warn("webhook.handoff_failed", "webhooks not processed near the database", {
      messages: deliveries.length,
      error,
    });
    if (!limit?.aborted) return false;
    for (const msg of batch.messages) msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    return true;
  }
}

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AppError } from "@relayrunner/errors";
import { WEBHOOK_QUEUE, type WebhookMessage } from "@relayrunner/github-webhooks";
import type { AppEnv } from "../app.ts";
import { createDb } from "../db/index.ts";
import { timingSafeEqual } from "../hmac.ts";
import { type Handoff, type Outcome, SIGNATURE, signBatch } from "../ingest/webhook-handoff.ts";
import { handleWebhookBatch } from "../ingest/webhook-queue.ts";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";

// Ten messages, each at most 128 KB on the queue, and room for characters JSON writes longer.
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_AGE_MS = 2 * 60_000;

/** What this Worker sends itself. The public hosts reach these too, so each request is signed. */
export const internalRoutes = new Hono<AppEnv>()
  // A webhook batch from the queue's consumer, to process near the database (webhook-handoff.ts).
  .post(
    "/webhook-batch",
    bodyLimit({
      maxSize: MAX_BATCH_BYTES,
      onError: () => {
        throw new AppError("PAYLOAD_TOO_LARGE");
      },
    }),
    async (c) => {
      const signature = c.req.header(SIGNATURE);
      if (!signature) throw new AppError("NOT_FOUND");
      const body = await c.req.text();
      if (!timingSafeEqual(signature, await signBatch(c.env, body)))
        throw new AppError("NOT_FOUND");
      const { sentAt, deliveries } = JSON.parse(body) as Handoff;
      if (Date.now() - sentAt > MAX_AGE_MS) throw new AppError("NOT_FOUND");
      // One that's never settled is retried.
      const outcomes = deliveries.map((): Outcome => ({}));
      const messages = deliveries.map((delivery, i) => ({
        ...delivery,
        ack: () => void (outcomes[i] = null),
        retry: (options: QueueRetryOptions = {}) => void (outcomes[i] = options),
      }));
      await loadCatalog(createDb(c.env.DB));
      await handleWebhookBatch(
        { queue: WEBHOOK_QUEUE, messages: messages as unknown as Message<WebhookMessage>[] },
        c.env,
      );
      return c.json(outcomes);
    },
  );

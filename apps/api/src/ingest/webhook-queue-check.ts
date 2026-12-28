import type { Env } from "../env.ts";
import { log } from "../log.ts";

// Deliveries waiting for a retry are old too, but few. A burst is many, but gone within seconds.
const MANY = 200;
const OLD_MS = 2 * 60_000;

/**
 * Runs every minute. Throws when webhooks pile up in the queue, since new jobs then wait for a
 * runner while nothing else fails. A cron that throws reaches operators (operator/health-issues.ts).
 */
export async function checkWebhookQueue(env: Env, now = Date.now()) {
  const { backlogCount, oldestMessageTimestamp } = await env.WEBHOOK_QUEUE.metrics();
  const oldestMs = oldestMessageTimestamp ? now - oldestMessageTimestamp.getTime() : 0;
  if (backlogCount < MANY || oldestMs < OLD_MS) return;
  log.warn("webhook.queue_stalled", "webhooks are piling up", { waiting: backlogCount, oldestMs });
  throw new Error("GitHub webhooks are piling up in the queue, so new jobs wait for a runner");
}

/**
 * Alerts on a rising count of webhook dead letters, not on single failures. An hourly cron
 * (wrangler.jsonc `triggers`) counts what was dead-lettered in the past hour; at or over the
 * threshold it logs `webhook dead letters rising` as an error (Workers Logs and Issues) and tells
 * operators wherever dead-letter alerts go (src/operator/notify.ts).
 */
import { countDeadLettersSince } from "./dead-letters.ts";
import { dashboardUrl } from "../email.ts";
import type { Env } from "../env.ts";
import { notifyOperators, slackLink } from "../operator/notify.ts";
import { log } from "../log.ts";

export const DEFAULT_ALERT_THRESHOLD = 10;
const WINDOW_MS = 60 * 60 * 1000;

export function alertThreshold(env: Env) {
  const value = Number(env.DEAD_LETTER_ALERT_THRESHOLD);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_ALERT_THRESHOLD;
}

/** Returns how many were dead-lettered in the window and whether that raised an alert. */
export async function checkDeadLetterGrowth(
  env: Env,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<{ count: number; alerted: boolean }> {
  const count = await countDeadLettersSince(env.DEAD_LETTERS, WINDOW_MS, now);
  const threshold = alertThreshold(env);
  if (count < threshold) return { count, alerted: false };
  log.error("webhook.dead_letters_rising", "webhook dead letters rising", {
    count,
    threshold,
    windowMinutes: 60,
  });
  const page = `${dashboardUrl(env)}/admin/webhooks`;
  await notifyOperators(
    env,
    {
      slack: `:rotating_light: ${count} GitHub webhook deliveries were dead-lettered in the past hour (alert at ${threshold}). ${slackLink(page, "Inspect and replay them")}.`,
      kind: "dead-letter-alert",
      emails: [{ template: "dead-letter-alert", context: { count, threshold } }],
    },
    fetcher,
  );
  return { count, alerted: true };
}

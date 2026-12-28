import { expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { checkWebhookQueue } from "./webhook-queue-check.ts";

const now = Date.parse("2026-12-27T16:15:00Z");
const check = (backlogCount: number, oldestMs?: number) => {
  const oldestMessageTimestamp = oldestMs === undefined ? undefined : new Date(now - oldestMs);
  const metrics = async () => ({ backlogCount, backlogBytes: 0, oldestMessageTimestamp });
  return checkWebhookQueue({ WEBHOOK_QUEUE: { metrics } } as unknown as Env, now);
};

test("fails when many webhooks have waited for minutes, and not for a burst or a few retries", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(check(2_500, 5 * 60_000)).rejects.toThrow("piling up");
  await check(2_500, 5_000);
  await check(70, 20 * 60_000);
  await check(0);
  warn.mockRestore();
});

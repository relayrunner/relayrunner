import { AppError } from "@relayrunner/errors";

// GitHub's hourly rate limit window: no reset it reports is longer than this.
export const RATE_LIMIT_WINDOW_MS = 60 * 60_000;
// The wait when a rate limit's answer carries no reset time, so a hold still ends.
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
// How many times one piece of work is held for a spent limit. A limit that never clears still ends
// the work rather than holding it forever.
export const MAX_RATE_LIMIT_HOLDS = 3;
// Held work returns spread over this window after the reset, so a burst of it does not spend the
// fresh quota in its first second and exhaust the limit again.
export const RATE_LIMIT_SPREAD_MS = 30_000;

/**
 * How long GitHub asked callers to wait when `error` is its rate limit, in milliseconds, or null
 * for any other error. The wait is GitHub's own reset (`retry-after`, or the time to
 * `x-ratelimit-reset`), so the next call is not refused for the same reason.
 */
export function rateLimitWaitMs(error: unknown, depth = 0): number | null {
  if (!(error instanceof Error) || depth > 3) return null;
  if (error instanceof AppError && error.code === "GITHUB_RATE_LIMITED")
    return clampWaitMs(error.retryAfter);
  return rateLimitWaitMs(error.cause, depth + 1);
}

function clampWaitMs(retryAfterSeconds: number | undefined) {
  const ms =
    retryAfterSeconds === undefined ? DEFAULT_RATE_LIMIT_WAIT_MS : retryAfterSeconds * 1000;
  return Math.min(Math.max(ms, 1_000), RATE_LIMIT_WINDOW_MS);
}

/** How long held work waits before it asks GitHub again: the reset, plus a spread. */
export function rateLimitHoldDelayMs(waitMs: number, spread = Math.random()) {
  return waitMs + Math.floor(Math.min(Math.max(spread, 0), 1) * RATE_LIMIT_SPREAD_MS);
}

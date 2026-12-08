import { describe, expect, test } from "vitest";
import { AppError } from "@relayrunner/errors";
import { GitHubRateLimitError } from "./github-api.ts";
import {
  MAX_RATE_LIMIT_HOLDS,
  RATE_LIMIT_SPREAD_MS,
  RATE_LIMIT_WINDOW_MS,
  rateLimitHoldDelayMs,
  rateLimitWaitMs,
} from "./rate-limit-wait.ts";

const limited = (retryAfter?: number) =>
  new GitHubRateLimitError("API rate limit exceeded for installation ID 1", undefined, retryAfter);

describe("rateLimitWaitMs", () => {
  test("waits GitHub's own reset time", () => {
    expect(rateLimitWaitMs(limited(600))).toBe(600_000);
  });

  test("waits a minute when the answer has no reset time", () => {
    expect(rateLimitWaitMs(limited())).toBe(60_000);
  });

  test("never waits longer than GitHub's hourly window", () => {
    expect(rateLimitWaitMs(limited(90 * 60))).toBe(RATE_LIMIT_WINDOW_MS);
  });

  test("finds the rate limit under a wrapper's cause", () => {
    const wrapped = new Error("pick failed", { cause: limited(300) });
    expect(rateLimitWaitMs(wrapped)).toBe(300_000);
  });

  test("is null for anything else", () => {
    expect(rateLimitWaitMs(new Error("boom"))).toBeNull();
    expect(rateLimitWaitMs(new AppError("INTERNAL_ERROR"))).toBeNull();
  });
});

describe("rateLimitHoldDelayMs", () => {
  test("waits the reset plus a bounded spread", () => {
    expect(rateLimitHoldDelayMs(600_000, 0)).toBe(600_000);
    expect(rateLimitHoldDelayMs(600_000, 1)).toBe(600_000 + RATE_LIMIT_SPREAD_MS);
    const random = rateLimitHoldDelayMs(600_000);
    expect(random).toBeGreaterThanOrEqual(600_000);
    expect(random).toBeLessThan(600_000 + RATE_LIMIT_SPREAD_MS);
  });

  test("holds a few times at most", () => {
    expect(MAX_RATE_LIMIT_HOLDS).toBeGreaterThan(0);
  });
});

import { expect, test } from "vitest";
import type { Machine } from "./machines.ts";
import { problemDetail } from "./runner-problem.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 26, 18);
const machine = (rest: Partial<Machine>): Machine => ({
  id: "a",
  name: "build-box",
  os: "linux",
  arch: "x64",
  lastSeenAt: null,
  revokedAt: null,
  createdAt: "2026-11-01T00:00:00Z",
  ...rest,
});

test("a machine that's been fine, or whose API predates this, has nothing to say", () => {
  expect(problemDetail(machine({}), NOW)).toBeNull();
  expect(problemDetail(machine({ unhealthy: null, recentFailures: null }), NOW)).toBeNull();
});

test("a skipped machine says how often it failed and how to fix it", () => {
  const unhealthy = { cause: "disk_full" as const, failures: 1, retryAt: 0 };
  const once = { cause: "disk_full" as const, times: 1, since: NOW, recoveredAt: null };
  expect(problemDetail(machine({ unhealthy, recentFailures: once, canRevoke: true }), NOW)).toBe(
    "Jobs go to the next runner in your order until one gets past setup here. Free up space on it, then try again.",
  );
  const again = { ...once, times: 4, since: NOW - 50 * HOUR };
  expect(problemDetail(machine({ unhealthy, recentFailures: again }), NOW)).toBe(
    "Jobs here started failing 4 times in the last 2 days. Jobs go to the next runner in your order until one gets past setup here. Free up space on it.",
  );
});

test("a machine that works again still says what was wrong", () => {
  const recentFailures = {
    cause: "disk_full" as const,
    times: 3,
    since: NOW - 5 * HOUR,
    recoveredAt: NOW - HOUR,
  };
  const text = problemDetail(machine({ recentFailures }), NOW);
  expect(text).toMatch(
    /^Its disk was full\. A job got past setup on Dec 26, .+, so it takes jobs again\./,
  );
  expect(text).toContain("Jobs here started failing 3 times in the last 5 hours.");
  expect(text).toContain("Free up space on it so it doesn't happen again.");
  const setup = { ...recentFailures, cause: "setup_failed" as const, times: 1 };
  expect(problemDetail(machine({ recentFailures: setup }), NOW)).toMatch(
    /^Its jobs were failing in setup\. .+ Check the runner on that machine so it doesn't happen again\.$/,
  );
});

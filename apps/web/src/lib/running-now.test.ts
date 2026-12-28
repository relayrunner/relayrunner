import { describe, expect, test } from "vitest";
import { type LiveJob, NO_LIVE_JOBS } from "@/lib/live-jobs";
import { hasOwnRunner, runningSummary } from "@/lib/running-now";

const job = {} as LiveJob;

describe("runningSummary", () => {
  test("counts running jobs, then queued ones, then says nothing is running", () => {
    expect(runningSummary({ ...NO_LIVE_JOBS, running: [job], queued: [job] }, false).title).toBe(
      "1 job running now",
    );
    expect(runningSummary({ ...NO_LIVE_JOBS, queued: [job, job] }, false).title).toBe(
      "2 jobs queued, none running",
    );
    expect(runningSummary(NO_LIVE_JOBS, false).tone).toBe("idle");
  });

  test("a failed read is unknown, even with an earlier answer in hand", () => {
    expect(runningSummary(undefined, true).tone).toBe("unknown");
    expect(runningSummary(NO_LIVE_JOBS, true).tone).toBe("unknown");
  });
});

test("hasOwnRunner needs a runner that wasn't removed", () => {
  const removed = { revokedAt: "2026-12-01T00:00:00Z" };
  expect(hasOwnRunner([removed, { revokedAt: null }])).toBe(true);
  expect(hasOwnRunner([removed])).toBe(false);
  expect(hasOwnRunner([])).toBe(false);
  expect(hasOwnRunner(undefined)).toBe(false);
});

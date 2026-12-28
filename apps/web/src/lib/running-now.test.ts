import { describe, expect, test } from "vitest";
import { type LiveJob, NO_LIVE_JOBS } from "@/lib/live-jobs";
import { busyText, hasOwnRunner, runningSummary } from "@/lib/running-now";
import { currentStep } from "@/lib/runs";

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

describe("busyText", () => {
  const MIN = 60_000;
  const on = (name: string, startedAt: number, medianMs: number | null) =>
    ({
      name,
      workflow: "CI",
      startedAt,
      typical: medianMs && { medianMs, p90Ms: medianMs, samples: 9 },
    }) as LiveJob;

  test("names a machine's only job and how long it has left", () => {
    expect(busyText([on("e2e", 0, 5 * MIN)], 2 * MIN)).toBe(" with CI / e2e, about 3:00 left");
    expect(busyText([on("e2e", 0, 5 * MIN)], 9 * MIN)).toBe(
      " with CI / e2e, slower than usual (5:00)",
    );
    expect(busyText([on("e2e", 0, null)], MIN)).toBe(" with CI / e2e");
  });

  test("with several jobs, says when the first should finish", () => {
    const jobs = [on("a", 0, 9 * MIN), on("b", 0, 4 * MIN), on("c", 0, null)];
    expect(busyText(jobs, MIN)).toBe(", next slot in about 3:00");
    expect(busyText([on("a", 0, null), on("b", 0, null)], MIN)).toBe("");
  });
});

test("a job's current step goes by its place, not GitHub's number", () => {
  const step = (number: number, name: string, status: string) => ({
    number,
    name,
    status,
    conclusion: null,
    startedAt: null,
    completedAt: null,
  });
  const steps = [step(1, "Set up job", "completed"), step(2, "Run tests", "completed")];
  // As GitHub answers: every step from the start, with a gap before the ones that clean up.
  expect(currentStep([...steps, step(40, "Post Run actions/checkout@v6", "in_progress")])).toEqual({
    name: "Post Run actions/checkout@v6",
    at: 3,
    of: 3,
  });
  expect(currentStep([...steps, step(3, "Deploy", "pending")])).toBeNull();
  expect(currentStep([])).toBeNull();
  expect(currentStep(null)).toBeNull();
});

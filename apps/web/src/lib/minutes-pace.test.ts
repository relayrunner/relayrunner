import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AccountUsage, MinutesProjection } from "@relayrunner/api-types";
import { paceText, runsOutAt } from "./minutes-pace";
import { setTimeZone } from "./time-zone";

beforeEach(() => setTimeZone("UTC"));
afterEach(() => setTimeZone(null));

const usage = (projection: Partial<MinutesProjection> | null, quota: number | null = 3000) =>
  ({
    installationId: 1,
    accountLogin: "your-org",
    accountType: "Organization",
    status: "ok",
    reason: null,
    plan: "team",
    quotaMinutes: quota,
    usedMinutes: 1500,
    grossAmount: 0,
    netAmount: 0,
    overageAmount: 0,
    burnRatePerHour: null,
    budget: null,
    cycleStart: "2026-11-01",
    readAt: null,
    spendApp: true,
    enterprise: null,
    projection: projection && {
      outlook: "on_track",
      minutesPerDay: 100,
      projectedMinutes: 2600,
      runsOutAt: null,
      resetsAt: "2026-12-01T00:00:00.000Z",
      ...projection,
    },
  }) satisfies AccountUsage;

describe("paceText", () => {
  test("says GitHub may refuse jobs once a trial's minutes are used up", () => {
    const trial = usage({ outlook: "over", projectedMinutes: 4200 });
    expect(paceText({ ...trial, enterpriseTrialEndsAt: "2026-12-10T00:00:00.000Z" })).toBe(
      "The trial's included minutes are used up, so GitHub may refuse jobs until they reset or you buy the plan.",
    );
  });

  test("says a trial's jobs are billed once GitHub bills overage", () => {
    const trial = usage({ outlook: "over", projectedMinutes: 4200 });
    expect(
      paceText({ ...trial, overageAmount: 3, enterpriseTrialEndsAt: "2026-12-10T00:00:00.000Z" }),
    ).toBe("At this pace, about 1,200 more billed min by the Dec 1 reset.");
  });

  test("doesn't say GitHub bills after a trial's minutes", () => {
    const trial = usage({ outlook: "runs_out", runsOutAt: "2026-11-23T14:00:00.000Z" });
    expect(paceText({ ...trial, enterpriseTrialEndsAt: "2026-12-10T00:00:00.000Z" })).toBe(
      "At this pace, the trial's included minutes run out around Nov 23, before the Dec 1 reset.",
    );
  });

  test("says when the minutes run out and that GitHub bills after", () => {
    expect(paceText(usage({ outlook: "runs_out", runsOutAt: "2026-11-23T14:00:00.000Z" }))).toBe(
      "At this pace, included minutes run out around Nov 23. GitHub bills jobs after that, until the Dec 1 reset.",
    );
  });

  test("names the minutes left unused when there's a surplus", () => {
    expect(paceText(usage({ outlook: "surplus", projectedMinutes: 1800 }))).toBe(
      "At this pace, about 1.2K of 3K min go unused by the Dec 1 reset.",
    );
  });

  test("projects the cycle's total when on track, and billed minutes once over", () => {
    expect(paceText(usage({}))).toBe("At this pace, about 2.6K of 3K min used by the Dec 1 reset.");
    expect(paceText(usage({ outlook: "over", projectedMinutes: 3800 }))).toBe(
      "At this pace, about 800 more billed min by the Dec 1 reset.",
    );
  });

  test("says nothing without a projection or a quota", () => {
    expect(paceText(usage(null))).toBeNull();
    expect(paceText(usage({}, null))).toBeNull();
  });
});

describe("runsOutAt", () => {
  const start = "2026-12-01T00:00:00.000Z";
  const reset = "2027-01-01T00:00:00.000Z";
  const day = (d: number) => Date.UTC(2026, 11, d);

  test("dates the quota at the cycle's average pace", () => {
    // 100 min a day for 10 days: 3,000 is reached 30 days in.
    expect(runsOutAt(1000, 3000, start, reset, day(11))).toBe(day(31));
  });

  test("gives no date when the minutes last, are used up, or nothing ran", () => {
    expect(runsOutAt(500, 3000, start, reset, day(11))).toBeNull();
    expect(runsOutAt(3000, 3000, start, reset, day(11))).toBeNull();
    expect(runsOutAt(0, 3000, start, reset, day(11))).toBeNull();
  });

  test("gives no date in the first few days of a cycle", () => {
    expect(runsOutAt(1000, 3000, start, reset, day(3))).toBeNull();
    expect(runsOutAt(1000, 3000, start, reset, day(3), "2026-12-09T00:00:00Z")).toBeNull();
  });

  test("takes a known forecast over the average", () => {
    expect(runsOutAt(500, 3000, start, reset, day(11), "2026-12-20T00:00:00Z")).toBe(day(20));
    expect(runsOutAt(2900, 3000, start, reset, day(11), null)).toBeNull();
  });
});

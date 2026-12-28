import { describe, expect, test } from "vitest";
import type { AccountUsage, MinutesProjection } from "@relayrunner/api-types";
import { paceText } from "./minutes-pace";
import { setTimeZone } from "./time-zone";

setTimeZone("UTC");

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

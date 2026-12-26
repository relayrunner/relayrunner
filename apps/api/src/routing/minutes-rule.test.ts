import { describe, expect, test } from "vitest";
import { minutesCheck, type MinutesUsage } from "./minutes-rule.ts";

const NOW = Date.parse("2026-11-09T18:00:00.000Z");
const HOUR = 60 * 60_000;

const usage = (fields: Partial<MinutesUsage> = {}): MinutesUsage => ({
  status: "ok",
  accountLogin: "acme",
  quotaMinutes: 2000,
  usedMinutes: 1000,
  burnRatePerHour: null,
  readAt: new Date(NOW - HOUR).toISOString(),
  ...fields,
});

describe("minutesCheck", () => {
  test("stops at a limit set in minutes, and at the quota when that's lower", () => {
    const at = (usedMinutes: number, minutes: number) =>
      minutesCheck(usage({ usedMinutes, quotaMinutes: 2000 }), { percent: 100, minutes }, NOW);
    expect(at(1499, 1500)).toBeNull();
    expect(at(1500, 1500)).toMatchObject({ reason: "minutes_limit", limitMinutes: 1500 });
    expect(at(2000, 9000)).toMatchObject({ reason: "minutes_limit" });
  });

  test("a plain limit lets unknown usage through", () => {
    for (const read of [
      null,
      usage({ status: "not_available" }),
      usage({ quotaMinutes: null }),
      usage({ readAt: null }),
    ])
      expect(minutesCheck(read, { percent: 80 }, NOW)).toBeNull();
  });

  test("a plain limit still counts an old reading", () => {
    const old = usage({ usedMinutes: 1900, readAt: new Date(NOW - 30 * HOUR).toISOString() });
    expect(minutesCheck(old, { percent: 80 }, NOW)).toMatchObject({ reason: "minutes_limit" });
  });

  test("a strict limit passes the job on while usage is unknown", () => {
    const strict = { percent: 80, strict: true } as const;
    expect(minutesCheck(null, strict, NOW)).toEqual({
      reason: "minutes_unknown",
      account: "",
      readAt: null,
    });
    expect(
      minutesCheck(usage({ status: "not_available", readAt: undefined }), strict, NOW),
    ).toEqual({ reason: "minutes_unknown", account: "acme", readAt: null });
    expect(minutesCheck(usage({ quotaMinutes: null }), strict, NOW)).toMatchObject({
      reason: "minutes_unknown",
      readAt: null,
    });
    expect(minutesCheck(usage({ readAt: null }), strict, NOW)).toMatchObject({
      reason: "minutes_unknown",
      readAt: null,
    });
  });

  test("a strict limit stops trusting a count read over six hours ago", () => {
    const strict = { percent: 80, strict: true } as const;
    const at = (hours: number) => usage({ readAt: new Date(NOW - hours * HOUR).toISOString() });
    expect(minutesCheck(at(5), strict, NOW)).toBeNull();
    expect(minutesCheck(at(7), strict, NOW)).toEqual({
      reason: "minutes_unknown",
      account: "acme",
      readAt: new Date(NOW - 7 * HOUR).toISOString(),
    });
  });

  test("a strict limit goes by the last count for six hours after a read fails", () => {
    const strict = { percent: 80, strict: true } as const;
    const failed = (hours: number, usedMinutes = 1000) =>
      usage({
        status: "not_available",
        usedMinutes,
        readAt: new Date(NOW - hours * HOUR).toISOString(),
      });
    expect(minutesCheck(failed(1), strict, NOW)).toBeNull();
    expect(minutesCheck(failed(1, 1700), strict, NOW)).toMatchObject({ reason: "minutes_limit" });
    expect(minutesCheck(failed(7), strict, NOW)).toMatchObject({ reason: "minutes_unknown" });
  });

  test("a strict limit trusts a count that is always current", () => {
    const live = usage({ readAt: undefined });
    expect(minutesCheck(live, { percent: 80, strict: true }, NOW)).toBeNull();
    expect(
      minutesCheck({ ...live, usedMinutes: 1700 }, { percent: 80, strict: true }, NOW),
    ).toMatchObject({ reason: "minutes_limit" });
  });
});

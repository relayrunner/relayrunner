import { describe, expect, test } from "vitest";
import { freeMinutesOf } from "./billing/avrea.ts";
import { type AvreaReading, avreaMinutes, avreaMinutesView } from "./avrea-account.ts";

const reading = (used = 1200, total = 3000): AvreaReading => ({
  ok: true,
  readAt: Date.parse("2026-12-18T12:00:00Z"),
  freeMinutes: { total, used, periodStart: "2026-12-01T00:00:00.000Z" },
});

describe("freeMinutesOf", () => {
  test("reads Avrea's free-tier minutes, as strings or numbers", () => {
    expect(
      freeMinutesOf({
        period_start: "2026-12-01T00:00:00Z",
        free_tier_minutes_total: "3000",
        free_tier_minutes_remaining: 1800,
      }),
    ).toEqual({ total: 3000, used: 1200, periodStart: "2026-12-01T00:00:00.000Z" });
  });

  test("counts the $12 credit left, in 2-vCPU minutes, over the minutes fields", () => {
    expect(
      freeMinutesOf({
        free_tier_minutes_total: 3000,
        free_tier_minutes_remaining: 2900,
        // $4.80 of the $12 spent, some of it on bigger runners or Git Mirroring.
        free_tier_cents_total: 1200,
        free_tier_cents_remaining: "720",
      }),
    ).toEqual({ total: 3000, used: 1200, periodStart: null });
  });

  test("never counts more used than the free tier, or less than none", () => {
    expect(
      freeMinutesOf({ free_tier_minutes_total: 3000, free_tier_minutes_remaining: 3200 })?.used,
    ).toBe(0);
    expect(
      freeMinutesOf({ free_tier_minutes_total: 3000, free_tier_minutes_remaining: 0 })?.used,
    ).toBe(3000);
  });

  test("is null when Avrea doesn't say, or has no free tier", () => {
    expect(freeMinutesOf({})).toBeNull();
    expect(freeMinutesOf({ free_tier_minutes_total: 3000 })).toBeNull();
    expect(
      freeMinutesOf({ free_tier_minutes_total: 0, free_tier_minutes_remaining: 0 }),
    ).toBeNull();
  });
});

describe("avreaMinutes", () => {
  test("is Avrea's own count, with no runway to leave", () => {
    expect(avreaMinutes(reading())).toEqual({
      status: "ok",
      accountLogin: "",
      quotaMinutes: 3000,
      usedMinutes: 1200,
      burnRatePerHour: null,
    });
  });

  test("never holds jobs back without a count", () => {
    expect(avreaMinutes(null)).toBeNull();
    expect(avreaMinutes({ ok: false, reason: "not_connected" })).toBeNull();
    expect(avreaMinutes({ ok: false, reason: "read_failed" })).toBeNull();
    expect(avreaMinutes({ ok: true, readAt: 0, freeMinutes: null })).toBeNull();
  });
});

describe("avreaMinutesView", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");

  test("shows Avrea's count and its billing period", () => {
    expect(avreaMinutesView(reading(), now)).toMatchObject({
      status: "ok",
      reason: null,
      quotaMinutes: 3000,
      usedMinutes: 1200,
      cycleStart: "2026-12-01T00:00:00.000Z",
      resetsAt: "2027-01-01T00:00:00.000Z",
      syncedAt: "2026-12-18T12:00:00.000Z",
    });
  });

  test("says why there's no count", () => {
    expect(avreaMinutesView({ ok: false, reason: "not_connected" }, now)).toMatchObject({
      status: "not_available",
      reason: "not_connected",
      quotaMinutes: 3000,
      usedMinutes: 0,
    });
    expect(avreaMinutesView({ ok: false, reason: "token_rejected" }, now).reason).toBe(
      "token_rejected",
    );
    expect(avreaMinutesView({ ok: true, readAt: now, freeMinutes: null }, now)).toMatchObject({
      status: "not_available",
      reason: "no_free_minutes",
    });
  });
});

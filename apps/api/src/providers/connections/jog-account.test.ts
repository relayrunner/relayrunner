import { describe, expect, test } from "vitest";
import type { SpendMinutes } from "../minutes/spend-minutes.ts";
import type { JogBalance } from "./billing/jog.ts";
import { jogHeld, jogMinutes, jogMinutesView, type JogReading } from "./jog-account.ts";

const reading = (changes: Partial<JogBalance> = {}): JogReading => ({
  ok: true,
  account: "acme",
  readAt: Date.parse("2026-12-16T12:00:00Z"),
  balance: {
    availableUsd: 12.5,
    creditLineUsd: 0,
    freeMinutes: { month: 5000, used: 4200, left: 800, pocketLeft: 0 },
    ...changes,
  },
});

describe("jogHeld", () => {
  test("passes the job on once there's no credit left to spend", () => {
    expect(jogHeld(reading())).toBeNull();
    expect(jogHeld(reading({ availableUsd: 0 }))).toEqual({ reason: "out_of_credit" });
    expect(jogHeld(reading({ availableUsd: -0.4 }))).toEqual({ reason: "out_of_credit" });
  });

  test("counts a credit line as room to spend", () => {
    expect(jogHeld(reading({ availableUsd: -3, creditLineUsd: 10 }))).toBeNull();
    expect(jogHeld(reading({ availableUsd: -10, creditLineUsd: 10 }))).toEqual({
      reason: "out_of_credit",
    });
  });

  test("never blocks without a reading or a balance", () => {
    expect(jogHeld(null)).toBeNull();
    expect(jogHeld({ ok: false, reason: "token_rejected" })).toBeNull();
    expect(jogHeld(reading({ availableUsd: null }))).toBeNull();
  });
});

describe("jogMinutes", () => {
  test("is Jog's own count, with no runway to leave", () => {
    expect(jogMinutes(reading())).toEqual({
      status: "ok",
      accountLogin: "acme",
      quotaMinutes: 5000,
      usedMinutes: 4200,
      burnRatePerHour: null,
    });
    expect(jogMinutes(reading({ freeMinutes: null }))).toBeNull();
    expect(jogMinutes({ ok: false, reason: "not_connected" })).toBeNull();
  });
});

describe("jogMinutesView", () => {
  const estimate: SpendMinutes = {
    status: "ok",
    reason: null,
    accountLogin: "acme",
    quotaMinutes: 5000,
    usedMinutes: 3100,
    burnRatePerHour: null,
    cycleStart: "2026-12-01T00:00:00.000Z",
    resetsAt: "2027-01-01T00:00:00.000Z",
    syncedAt: null,
  };

  test("shows Jog's count when connected, and the estimate otherwise", () => {
    expect(jogMinutesView(reading(), estimate).usedMinutes).toBe(4200);
    expect(jogMinutesView({ ok: false, reason: "not_connected" }, estimate)).toBe(estimate);
  });

  test("Jog's own count is for the calendar month, whatever day is set", () => {
    const moved = {
      ...estimate,
      cycleStart: "2026-12-15T00:00:00.000Z",
      resetsAt: "2027-01-15T00:00:00.000Z",
    };
    expect(jogMinutesView(reading(), moved, Date.UTC(2026, 11, 20))).toMatchObject({
      cycleStart: "2026-12-01T00:00:00.000Z",
      resetsAt: "2027-01-01T00:00:00.000Z",
      resetReported: true,
    });
  });
});

import { describe, expect, test } from "vitest";
import {
  BoatBudget,
  boatHeld,
  boatMinutes,
  boatMinutesView,
  boatWallet,
  type BoatReading,
  ranOutOfStarts,
} from "./boat-limits.ts";
import { type BoatAccount, parseAccount, type StartsLeft } from "../provider-billing/boat.ts";
import limits from "../provider-billing/fixtures/boat-limits.json";

const starts = (minute: number, hour: number, day: number): StartsLeft => ({
  minute: { remaining: minute, limit: 12 },
  hour: { remaining: hour, limit: 60 },
  day: { remaining: day, limit: 200 },
});

describe("ranOutOfStarts", () => {
  test("names the hour or day window with no starts left", () => {
    expect(ranOutOfStarts(starts(5, 10, 100))).toBeNull();
    expect(ranOutOfStarts(starts(5, 0, 100))).toEqual({ window: "hour", limit: 60 });
    expect(ranOutOfStarts(starts(5, 0, 0))).toEqual({ window: "hour", limit: 60 });
    expect(ranOutOfStarts(starts(5, 10, 0))).toEqual({ window: "day", limit: 200 });
  });

  test("a full minute window doesn't pass the job on, since Boat waits for it", () => {
    expect(ranOutOfStarts(starts(0, 10, 100))).toBeNull();
  });

  test("counts the jobs sent since the reading, and never blocks without one", () => {
    expect(ranOutOfStarts(starts(5, 2, 100), 1)).toBeNull();
    expect(ranOutOfStarts(starts(5, 2, 100), 2)).toEqual({ window: "hour", limit: 60 });
    expect(ranOutOfStarts(null, 50)).toBeNull();
    expect(ranOutOfStarts({ minute: null, hour: null, day: null }, 50)).toBeNull();
  });
});

const account = (over: Partial<BoatAccount> = {}): BoatAccount => ({
  ...parseAccount(limits),
  ...over,
});
const reading = (over: Partial<BoatAccount> = {}): BoatReading => ({
  ok: true,
  account: account(over),
  accountLogin: "relayrunner",
  readAt: Date.parse("2026-11-28T12:00:00Z"),
});

describe("parseAccount", () => {
  test("reads the included time, wallet and plan from /limits", () => {
    const parsed = parseAccount(limits);
    expect(parsed.included).toEqual({
      hours: 555.56,
      hoursLeft: 312.7,
      periodEnd: "2026-12-01T00:00:00.000Z",
    });
    expect(parsed.walletUsd).toBe(52.4);
    expect(parsed.canStart).toBe(true);
    expect(parsed.plan.key).toBe("box_20");
    expect(parsed.starts.hour).toEqual({ remaining: 48, limit: 60 });
  });

  test("an unlimited account includes nothing to count", () => {
    expect(parseAccount({ unlimited: true, planIncluded: null }).included).toBeNull();
  });
});

describe("boatMinutes", () => {
  test("counts included time in minutes of a default machine", () => {
    expect(boatMinutes(reading())).toEqual({
      status: "ok",
      accountLogin: "relayrunner",
      quotaMinutes: 555.56 * 60,
      usedMinutes: expect.closeTo((555.56 - 312.7) * 60, 6),
      burnRatePerHour: null,
    });
  });

  test("never blocks without a reading or included time", () => {
    expect(boatMinutes(null)).toBeNull();
    expect(boatMinutes({ ok: false, reason: "read_failed" })).toBeNull();
    expect(boatMinutes(reading({ included: null }))).toBeNull();
  });
});

describe("boatHeld", () => {
  test("passes jobs on only when Boat wouldn't start them", () => {
    expect(boatHeld(reading())).toBeNull();
    expect(boatHeld(reading({ billingStatus: "suspended" }))).toEqual({
      reason: "account_suspended",
    });
    expect(boatHeld(reading({ canStart: false }))).toEqual({ reason: "account_held" });
    const spent = { hours: 555.56, hoursLeft: 0, periodEnd: null };
    expect(boatHeld(reading({ canStart: false, included: spent, walletUsd: 0 }))).toEqual({
      reason: "out_of_credit",
    });
    // Past the included time but paying from the wallet: Boat still starts jobs.
    expect(boatHeld(reading({ included: spent, walletUsd: 0 }))).toBeNull();
    expect(boatHeld({ ok: false, reason: "not_connected" })).toBeNull();
  });
});

describe("boatMinutesView", () => {
  test("shows the included time, when it resets, and the wallet", () => {
    const view = boatMinutesView(reading());
    expect(view).toMatchObject({
      status: "ok",
      reason: null,
      accountLogin: "relayrunner",
      quotaMinutes: 555.56 * 60,
      resetsAt: "2026-12-01T00:00:00.000Z",
      cycleStart: "2026-11-01T00:00:00.000Z",
      plan: "box_20",
      planUsd: 20,
      balanceUsd: 52.4,
      held: null,
    });
    // $0.036 an hour: the $20 plan's 555.56 hours are its $20.
    expect(view.quotaMinutes * view.usdPerMinute).toBeCloseTo(20, 1);
  });

  test("says why there's nothing to show", () => {
    expect(boatMinutesView({ ok: false, reason: "not_connected" })).toMatchObject({
      status: "not_available",
      reason: "not_connected",
    });
    expect(boatMinutesView(reading({ included: null }))).toMatchObject({
      status: "not_available",
      reason: "no_free_minutes",
    });
  });
});

describe("BoatBudget", () => {
  const ranOut = (hour: number) =>
    reading({ starts: { minute: null, hour: { remaining: hour, limit: 60 }, day: null } });

  test("reuses a reading, spends it as jobs go to Boat, and reads again once it's old", async () => {
    const budget = new BoatBudget(10_000);
    let reads = 0;
    const read = async () => {
      reads++;
      return ranOut(2);
    };
    expect(await budget.starts(read, 0)).toBeNull();
    budget.took();
    expect(await budget.starts(read, 1_000)).toBeNull();
    budget.took();
    expect(await budget.starts(read, 2_000)).toEqual({ window: "hour", limit: 60 });
    expect((await budget.read(read, 3_000)).taken).toBe(2);
    expect(reads).toBe(1);
    // A fresh reading starts the count again.
    expect(await budget.starts(read, 10_000)).toBeNull();
    expect(reads).toBe(2);
  });

  test("a failed read takes the job, and is tried again next job", async () => {
    const budget = new BoatBudget();
    let reads = 0;
    const read = async (): Promise<BoatReading> => {
      reads++;
      throw new Error("down");
    };
    expect(await budget.starts(read, 0)).toBeNull();
    expect(await budget.starts(read, 1)).toBeNull();
    expect(reads).toBe(2);
  });
});

describe("boatWallet", () => {
  const ctx = (installations: unknown[]) => ({
    token: "tok",
    options: {},
    fetch: (async () => Response.json({ ok: true, installations })) as unknown as typeof fetch,
  });

  test("reads the wallet the workspace's own GitHub account's jobs bill", async () => {
    const org = [{ accountLogin: "relayrunner", teamId: "team_1", repositories: [] }];
    expect(await boatWallet(ctx(org), "relayrunner")).toBe("team_1");
    const personal = [{ accountLogin: "atticoos", teamId: null, repositories: [] }];
    expect(await boatWallet(ctx(personal), "atticoos")).toBe("personal");
    // Boat's app isn't on the account: the connection's active wallet.
    expect(await boatWallet(ctx([]), "relayrunner")).toBeNull();
    expect(await boatWallet(ctx(org), null)).toBeNull();
  });
});

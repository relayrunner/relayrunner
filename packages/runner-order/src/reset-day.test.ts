import { describe, expect, test } from "vitest";
import { isResetDay, monthAfter, nextReset, periodStart, reportedResetDay } from "./reset-day.ts";

const at = (iso: string) => new Date(iso).getTime();
const period = (iso: string, day?: number) =>
  [periodStart(at(iso), day), nextReset(at(iso), day)].map((d) => d.toISOString().slice(0, 10));

describe("reset days", () => {
  test("without a day, a period is the calendar month", () => {
    expect(period("2026-12-24T15:00:00Z")).toEqual(["2026-12-01", "2027-01-01"]);
    expect(period("2026-12-01T00:00:00Z")).toEqual(["2026-12-01", "2027-01-01"]);
  });

  test("starts on the day, from its first moment in UTC, across a year's end", () => {
    expect(period("2026-12-24T15:00:00Z", 15)).toEqual(["2026-12-15", "2027-01-15"]);
    expect(period("2027-01-14T23:59:59.999Z", 15)).toEqual(["2026-12-15", "2027-01-15"]);
    expect(period("2027-01-15T00:00:00Z", 15)).toEqual(["2027-01-15", "2027-02-15"]);
  });

  test("a day the month doesn't have is its last day, and comes back the month after", () => {
    expect(period("2027-02-10T00:00:00Z", 31)).toEqual(["2027-01-31", "2027-02-28"]);
    expect(period("2027-02-28T00:00:00Z", 31)).toEqual(["2027-02-28", "2027-03-31"]);
    expect(period("2027-03-30T00:00:00Z", 31)).toEqual(["2027-02-28", "2027-03-31"]);
    expect(period("2028-02-29T00:00:00Z", 30)).toEqual(["2028-02-29", "2028-03-30"]);
  });

  test("a month after a start the provider reports, or nothing without one", () => {
    expect(monthAfter("2026-12-15T00:00:00Z")).toBe("2027-01-15T00:00:00.000Z");
    expect(monthAfter("2027-01-31T00:00:00Z")).toBe("2027-02-28T00:00:00.000Z");
    expect(monthAfter(null)).toBeNull();
    expect(monthAfter("soon")).toBeNull();
  });

  test("reads the day behind a reported period, from its end when it starts on a short month's last", () => {
    const day = (start: string | null, end: string | null = null) =>
      reportedResetDay(start ? new Date(start) : null, end ? new Date(end) : null);
    expect(day("2026-12-15T08:30:00Z", "2027-01-15T08:30:00Z")).toBe(15);
    expect(day("2027-02-28T00:00:00Z", "2027-03-31T00:00:00Z")).toBe(31);
    expect(day("2027-02-28T00:00:00Z")).toBe(28);
    // An end given as the period's last moment.
    expect(day("2026-12-01T00:00:00Z", "2026-12-31T23:59:59Z")).toBe(1);
    expect(day("2026-11-30T00:00:00Z", "2026-12-30T23:59:59Z")).toBe(31);
    expect(day(null, "2027-01-15T10:00:00Z")).toBe(15);
    expect(day(null)).toBeNull();
  });

  test("accepts whole days from 1 to 31", () => {
    expect([1, 15, 31].every(isResetDay)).toBe(true);
    expect([0, 32, 1.5, "15", null, undefined].some(isResetDay)).toBe(false);
  });
});

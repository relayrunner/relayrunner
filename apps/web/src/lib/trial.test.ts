import { afterEach, beforeEach, expect, test } from "vitest";
import { setTimeZone } from "./time-zone.ts";
import { trialEnd } from "./trial.ts";

beforeEach(() => setTimeZone("America/New_York"));
afterEach(() => setTimeZone(null));

test("a trial's end counts calendar days in the dashboard's zone", () => {
  // Jan 5, 6:59 PM in New York.
  const end = "2027-01-05T23:59:00Z";
  expect(trialEnd(end, Date.parse("2026-12-22T18:00:00Z"))).toBe("Ends Jan 5 (14 days left)");
  // Already Jan 5 in UTC, still the 4th in New York.
  expect(trialEnd(end, Date.parse("2027-01-05T04:00:00Z"))).toBe("Ends Jan 5 (1 day left)");
  expect(trialEnd(end, Date.parse("2027-01-05T15:00:00Z"))).toBe("Ends today");
});

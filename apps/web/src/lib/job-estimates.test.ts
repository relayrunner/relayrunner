import type { StepEstimate } from "@relayrunner/api-types";
import { expect, test } from "vitest";
import { alternativeText, estimateReason, estimateTime } from "./job-estimates.ts";

const step = (fields: Partial<StepEstimate> = {}): StepEstimate => ({
  runner: "ubuntu-latest",
  ms: 190_000,
  usd: 0.024,
  basis: "runs",
  runs: 20,
  ...fields,
});

test("marks rough times, and has none without runs", () => {
  expect(estimateTime(step())).toBe("3:10");
  expect(estimateTime(step({ basis: "few", runs: 2 }))).toBe("~3:10");
  expect(estimateTime(step({ varies: true }))).toBe("~3:10");
  expect(estimateTime(step({ basis: "none", ms: null, usd: null }))).toBe("—");
});

test("says what an estimate is based on", () => {
  expect(estimateReason(step())).toBe("From this job's last 20 runs here.");
  expect(estimateReason(step({ basis: "speed", from: "ubuntu-latest", sharedJobs: 4 }))).toBe(
    "From 20 runs on ubuntu-latest, adjusted for how 4 jobs compared on both.",
  );
  expect(estimateReason(step({ varies: true, usd: null }))).toBe(
    "From this job's last 20 runs here. Its times vary a lot. This runner has no known price.",
  );
});

test("says what another order would have changed, leaving out what stays the same", () => {
  expect(alternativeText({ first: "depot", runs: 320, usdSaved: 4.1, msSaved: -38 * 60_000 })).toBe(
    "With Depot first, 320 runs would have cost $4.10 less and taken 38 minutes longer.",
  );
  expect(alternativeText({ first: "machine", runs: 1, usdSaved: 0, msSaved: 60_000 })).toBe(
    "With Self-hosted first, 1 run would have taken 1 minute less.",
  );
});

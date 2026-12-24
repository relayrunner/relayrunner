import type { LongWait } from "@relayrunner/api-types";
import type { RunnerStep } from "@relayrunner/runner-order";
import { describe, expect, test } from "vitest";
import type { AccountUsage } from "./actions-usage";
import { limitSuggestion, planLimit } from "./running-limit";

const waits: LongWait[] = [
  { key: "depot", jobs: 12 },
  { key: "github", jobs: 9 },
];
const depot: RunnerStep = { key: "depot" };
const github: RunnerStep = { key: "github" };

describe("limitSuggestion", () => {
  test.each<[string, RunnerStep[], ReturnType<typeof limitSuggestion>]>([
    ["jobs keep waiting", [depot, github], { jobs: 12, next: true }],
    ["a limit is set", [{ ...depot, maxRunning: { vcpus: 32 } }, github], null],
    ["a longest wait is set", [{ ...depot, maxWait: { minutes: 5 } }, github], null],
    ["a later step of the provider has one", [depot, { ...depot, maxRunning: { jobs: 5 } }], null],
    ["it's turned off", [{ ...depot, skipped: true }, github], null],
    [
      "the next step is turned off",
      [depot, { ...github, skipped: true }],
      { jobs: 12, next: false },
    ],
    ["the next step is the same provider", [depot, depot], { jobs: 12, next: false }],
    ["few jobs waited", [github, depot], null],
  ])("%s", (_name, steps, expected) => {
    expect(limitSuggestion(steps, 0, waits, () => true)).toEqual(expected);
  });

  test("not on to a provider that can't run jobs", () => {
    const usable = (key: string) => key !== "github";
    expect(limitSuggestion([depot, github], 0, waits, usable)).toEqual({ jobs: 12, next: false });
  });

  test("only on the first of a provider's steps", () => {
    expect(limitSuggestion([depot, github, depot], 2, waits, () => true)).toBeNull();
    const off: RunnerStep = { ...depot, skipped: true };
    expect(limitSuggestion([off, depot, github], 1, waits, () => true)).toEqual({
      jobs: 12,
      next: true,
    });
  });
});

describe("planLimit", () => {
  const account = (over: Partial<AccountUsage>) =>
    ({ plan: null, enterprise: null, ...over }) as AccountUsage;
  test("is known for GitHub, from the account's plan", () => {
    expect(planLimit("github", account({ plan: "team" }))).toEqual({ limit: 60, unit: "jobs" });
    expect(planLimit("github", account({ enterprise: "acme" }))?.limit).toBe(500);
    expect(planLimit("github", account({}))).toBeNull();
    expect(planLimit("github", null)).toBeNull();
    expect(planLimit("depot", account({ plan: "team" }))).toBeNull();
  });
});

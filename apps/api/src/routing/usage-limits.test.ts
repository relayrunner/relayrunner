import { testRoute } from "./testing-route.ts";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import { describe, expect, test } from "vitest";
import {
  countRelay,
  countRouted,
  overLimit,
  overSoftLimit,
  type UsageCount,
} from "./usage-limits.ts";

const at = Date.UTC(2026, 11, 8, 12, 0, 30);

describe("countRelay", () => {
  test("counts within a minute and a day, and starts each over when it moves on", () => {
    const first = countRelay(undefined, at);
    expect(first).toMatchObject({ minuteCount: 1, day: "2026-12-08", dayCount: 1 });
    const second = countRelay(first, at + 10_000);
    expect(second).toMatchObject({ minuteCount: 2, dayCount: 2 });
    const nextMinute = countRelay(second, at + 60_000);
    expect(nextMinute).toMatchObject({ minuteCount: 1, dayCount: 3 });
    const nextDay = countRelay(nextMinute, Date.UTC(2026, 11, 9, 0, 0, 1));
    expect(nextDay).toMatchObject({ minuteCount: 1, day: "2026-12-09", dayCount: 1 });
  });

  test("counts the UTC month and keeps the month before's total when it moves on", () => {
    const first = countRouted(countRelay(countRelay(undefined, at), at + 1000), at + 1000);
    expect(first).toMatchObject({ month: "2026-12", monthCount: 2, monthRouted: 1 });
    const nextMonth = countRelay(first, Date.UTC(2027, 0, 1, 0, 0, 1));
    expect(nextMonth).toMatchObject({
      month: "2027-01",
      monthCount: 1,
      monthRouted: 0,
      lastMonth: { month: "2026-12", count: 2, routed: 1 },
    });
    // A count saved before the month fields existed starts its month at this relay.
    const { month: _month, monthCount: _count, ...old } = first;
    expect(countRelay(old, at + 2000)).toMatchObject({ month: "2026-12", monthCount: 1 });
  });

  test("a batch relay's later legs read the counts without adding to them", () => {
    const first = countRelay(undefined, at);
    expect(countRelay(first, at + 10_000, 0)).toMatchObject({ minuteCount: 1, dayCount: 1 });
    expect(countRelay(first, at + 60_000, 0)).toMatchObject({ minuteCount: 0, dayCount: 1 });
  });
});

describe("overLimit", () => {
  const count = (minuteCount: number, dayCount: number): UsageCount => ({
    minute: 0,
    minuteCount,
    day: "2026-12-08",
    dayCount,
  });

  test("is null at or under both limits", () => {
    expect(
      overLimit(count(600, 10_000), { minute: 600, day: 10_000, jobsPerMonth: null }),
    ).toBeNull();
  });

  test("names the day first, then the minute", () => {
    expect(overLimit(count(601, 10_001), { minute: 600, day: 10_000, jobsPerMonth: null })).toEqual(
      {
        window: "day",
        limit: 10_000,
      },
    );
    expect(overLimit(count(601, 5), { minute: 600, day: 10_000, jobsPerMonth: null })).toEqual({
      window: "minute",
      limit: 600,
    });
  });

  test("a soft daily limit is named on its own, and leaves the minute's in force", () => {
    const soft = { minute: 600, day: 25_000, jobsPerMonth: null, daySoft: true } as const;
    expect(overLimit(count(5, 25_001), soft)).toBeNull();
    expect(overLimit(count(601, 25_001), soft)).toEqual({ window: "minute", limit: 600 });
    expect(overSoftLimit(count(5, 25_001), soft)).toEqual({ window: "day", limit: 25_000 });
    expect(overSoftLimit(count(5, 25_000), soft)).toBeNull();
    expect(overSoftLimit(count(5, 25_001), { ...soft, daySoft: undefined })).toBeNull();
  });

  test("a null limit never trips", () => {
    expect(overLimit(count(1e6, 1e6), { minute: null, day: null, jobsPerMonth: null })).toBeNull();
  });
});

describe("the workspace relay limit", () => {
  const over = { window: "day" as const, limit: 10 };
  const job = {
    ...relayInputs({
      machine: ["self-hosted"],
      github: ["ubuntu-latest"],
      depot: ["depot-ubuntu-24.04"],
    }),
    private: true,
  };
  const machine = async () => "rr-0123456789ab";

  test("every step but GitHub-hosted sits the job out, saying why", async () => {
    const order: RunnerOrder = {
      steps: [{ key: "machine" }, { key: "depot" }, { key: "github" }],
    };
    expect(await testRoute(order, job, { over, pickMachine: machine })).toEqual({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [
        { key: "machine", reason: "usage_limit", usage: over },
        { key: "depot", reason: "usage_limit", usage: over },
      ],
      notInOrder: [],
    });
  });

  test("never adds GitHub-hosted to an order that leaves it out", async () => {
    const order: RunnerOrder = { steps: [{ key: "machine" }] };
    const decision = await testRoute(order, job, { over, pickMachine: machine });
    expect(decision).toMatchObject({
      runner: null,
      reason: expect.stringContaining("passed its limit of 10 relays a day"),
      skipped: [{ key: "machine", reason: "usage_limit", usage: over }],
    });
  });

  test("keeps GitHub-hosted turned off when someone turned it off", async () => {
    const order: RunnerOrder = { steps: [{ key: "machine" }, { key: "github", skipped: true }] };
    const decision = await testRoute(order, job, { over, pickMachine: machine });
    expect(decision).toMatchObject({ runner: null });
  });

  test("keeps a step someone turned off as turned off", async () => {
    const order: RunnerOrder = { steps: [{ key: "depot", skipped: true }, { key: "github" }] };
    const decision = await testRoute(order, job, { over, pickMachine: machine });
    expect(decision.skipped).toEqual([{ key: "depot", reason: "turned_off" }]);
  });
});

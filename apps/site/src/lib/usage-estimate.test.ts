import { describe, expect, test } from "vitest";
import { estimatePlans, machineRows, runnerPrices } from "./provider-page";
import type { IntegrationId } from "./integrations";
import { estimateUsage, usageDollars } from "./usage-estimate";

describe("integration usage estimate", () => {
  test("only counts the share routed to the provider against plan credit", () => {
    const result = estimateUsage(6000, 30, 0.00175);
    expect(result.routed).toBe(1800);
    expect(result.other).toBe(4200);
    expect(usageDollars(result.amount)).toBe("$3.15");
  });

  test("scales Blacksmith's allowance by runner size and stops at zero", () => {
    expect(estimateUsage(6000, 30, 0.004, 3000).amount).toBe(0);
    const larger = estimateUsage(6000, 30, 0.008, options("blacksmith", 4)[0]!.covered);
    expect(larger.free).toBe(1500);
    expect(larger.paid).toBe(300);
    expect(usageDollars(larger.amount)).toBe("$2.40");
    expect(estimateUsage(6000, 30, 0.008).paid).toBe(1800);
  });

  test("distinguishes zero minutes from usage that costs less than a cent", () => {
    expect(usageDollars(estimateUsage(100, 0, 0.0025).amount)).toBe("$0.00");
    expect(usageDollars(estimateUsage(100, 1, 0.0025).amount)).toBe("< $0.01");
  });
});

function options(id: IntegrationId, cpus = 2, system = "x64") {
  const rows = runnerPrices(id, machineRows(id));
  const row = rows.find((r) => r.system === system && (system === "mac" || r.vcpus === cpus))!;
  return estimatePlans(id, row);
}

describe("monthly plan allowances", () => {
  test.each([
    ["checklane", 1500],
    ["runloft", 1500],
    ["zipline", 3000],
    ["jog", 2500],
    ["depot", 1000],
    ["latchkey", 1000],
    ["monkci", 2500],
  ] as const)("%s accounts for 4 vCPU", (id, covered) => {
    expect(options(id, 4)[0]?.covered).toBeCloseTo(covered);
  });
  test("uses separate macOS minutes and platform multipliers", () => {
    expect(options("tuist")[0]?.covered).toBe(2500);
    expect(options("tuist", 2, "mac")).toMatchObject([
      { covered: 100, capped: true },
      { covered: 100, capped: false },
    ]);
    expect(options("groundbox", 4, "win")[0]?.covered).toBeCloseTo(750);
    expect(options("groundbox", 6, "mac")[0]?.covered).toBeCloseTo(420);
    expect(options("namespace", 2)[1]?.covered).toBe(50000);
  });
  test("bills only the plan fee until the allowance runs out", () => {
    const plan = options("monkci")[0]!;
    expect(plan.name).toBe("Pro");
    expect(estimateUsage(5000, 100, 0.004, plan.covered, plan.fee).amount).toBe(20);
    expect(estimateUsage(6000, 100, 0.004, plan.covered, plan.fee).amount).toBe(24);
  });
  test("converts recurring dollar credits at the runner rate", () => {
    expect(options("github").map((p) => p.covered)).toEqual([2000, 3000, 3000, 50000]);
    expect(options("ubicloud")[0]?.credit).toBe(2.5);
    expect(options("avrea")[0]?.credit).toBe(12);
  });
  test("respects Hobby limits and excludes one-time bonuses and shared House credit", () => {
    expect(options("homemade")[0]).toMatchObject({ capped: true, covered: 600 });
    expect(options("homemade", 4)[0]?.name).toBe("Pro");
    expect(options("starsling")).toEqual([]);
    expect(options("house")).toEqual([]);
  });
});

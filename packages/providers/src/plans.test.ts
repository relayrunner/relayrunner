import { describe, expect, it, vi } from "vitest";
import {
  limitLines,
  monthlyAllowances,
  type PlanCap,
  PLANS,
  RUNNER_CLOUD_IDS,
  startsAt,
  twoVcpuMinute,
} from "./plans.ts";
import { HOSTED_PROVIDER_IDS } from "./index.ts";

// Prices change on set days, so pin the clock: these tests check the prices in force on this day.
// Bump it when a test needs a price that starts later.
vi.hoisted(() => vi.setSystemTime(new Date("2026-12-01T12:00:00Z")));

describe("plans", () => {
  it("offers the third-party runner clouds, not GitHub", () => {
    // Every runner cloud in providers/catalog that sells plans, in its order; RunsOn sells none.
    expect(RUNNER_CLOUD_IDS).toEqual(HOSTED_PROVIDER_IDS.filter((id) => id !== "runs-on"));
  });

  it("lists each provider's plans cheapest first", () => {
    for (const { plans } of Object.values(PLANS)) {
      const fees = plans.map((plan) => plan.feeUsd ?? Infinity);
      expect(fees).toEqual(fees.toSorted((a, b) => a - b));
    }
  });

  it("says what the cheapest plan costs", () => {
    expect(startsAt(PLANS.boat!)).toBe("$20/mo");
    expect(startsAt(PLANS.blacksmith!)).toBe("Pay as you go");
    // A one-machine free tier or a trial isn't where real CI starts.
    expect(startsAt(PLANS.instabox!)).toBe("$20/mo");
    expect(startsAt(PLANS.monkci!)).toBe("$20/mo");
    expect(startsAt(PLANS.lizard!)).toBe("$19/mo");
    expect(startsAt(PLANS.groundbox!)).toBe("Pay as you go");
    expect(startsAt(PLANS.checklane!)).toBe("Pay as you go");
    expect(startsAt(PLANS.avrea!)).toBe("Pay as you go");
    expect(startsAt(PLANS.luxor!)).toBe("Pay as you go");
    expect(startsAt(PLANS.flamewill!)).toBe("Pay as you go");
    // Hobby runs one VM at a time, so it's Pro that counts.
    expect(startsAt(PLANS.homemade!)).toBe("$20/mo");
    expect(startsAt(PLANS.jog!)).toBe("Pay as you go");
    expect(startsAt(PLANS.heaven!)).toBe("Pay as you go");
    expect(startsAt(PLANS.tuist!)).toBe("Pay as you go");
    expect(startsAt(PLANS.beam!)).toBe("$20/mo");
    expect(startsAt(PLANS.bead!)).toBe("Pay as you go");
    expect(startsAt(PLANS.quietrobot!)).toBe("Pay as you go");
    expect(startsAt(PLANS.zipline!)).toBe("Pay as you go");
    expect(startsAt(PLANS.house!)).toBe("$20/mo");
  });

  it("prices a 2 vCPU Linux minute from the price list, or the plan where the list has none", () => {
    expect(twoVcpuMinute("blacksmith")).toBeCloseTo(0.004);
    expect(twoVcpuMinute("depot")).toBeCloseTo(0.006);
    expect(twoVcpuMinute("boat")).toBeCloseTo(0.0003);
    expect(twoVcpuMinute("namespace")).toBe(0.003);
    expect(twoVcpuMinute("berrybox")).toBe(0.002);
    // Listed runner clouds come from the price list, at a 2 vCPU size.
    expect(twoVcpuMinute("latchkey")).toBe(0.0025);
    expect(twoVcpuMinute("celesto")).toBe(0.0005);
    expect(twoVcpuMinute("instabox")).toBeCloseTo(0.000283, 6);
    expect(twoVcpuMinute("monkci")).toBe(0.004);
    expect(twoVcpuMinute("lizard")).toBeCloseTo(0.00027, 6);
    expect(twoVcpuMinute("groundbox")).toBe(0.0035);
    expect(twoVcpuMinute("checklane")).toBe(0.002);
    expect(twoVcpuMinute("avrea")).toBe(0.004);
    expect(twoVcpuMinute("luxor")).toBe(0.004);
    expect(twoVcpuMinute("flamewill")).toBe(0.0009);
    expect(twoVcpuMinute("homemade")).toBeCloseTo(0.00027, 6);
    expect(twoVcpuMinute("jog")).toBe(0.0012);
    expect(twoVcpuMinute("heaven")).toBeCloseTo(0.000667, 6);
    expect(twoVcpuMinute("tuist")).toBeCloseTo(0.0024, 6);
    expect(twoVcpuMinute("beam")).toBe(0.003);
    expect(twoVcpuMinute("bead")).toBeCloseTo(0.001);
    expect(twoVcpuMinute("quietrobot")).toBe(0.002);
    expect(twoVcpuMinute("zipline")).toBeCloseTo(0.002);
    expect(twoVcpuMinute("house")).toBe(0.00175);
    expect(twoVcpuMinute("other")).toBeNull();
  });

  it("lists trial-only providers with a trial and nothing free", () => {
    for (const id of ["depot", "latchkey", "monkci"] as const) {
      expect(PLANS[id]?.free).toBeUndefined();
      expect(PLANS[id]?.trialDays).toBeGreaterThan(0);
    }
  });

  it("writes a plan's limits from its caps, then what only words say", () => {
    const cap = (of: PlanCap["of"], max: number | null, rest: Partial<PlanCap> = {}): PlanCap => ({
      of,
      max,
      quotes: [],
      ...rest,
    });
    const plan = { name: "Pro", included: "None" };
    expect(
      limitLines({
        ...plan,
        caps: [
          cap("vcpus", 1200, { higher: [{ max: 2400, when: "on request" }] }),
          cap("jobs", 1, { platforms: ["mac"] }),
          cap("jobs", null),
          cap("jobHours", 6),
          cap("jobVcpus", 16),
          cap("hoursPerDay", 2),
        ],
      }),
    ).toEqual([
      "1,200 vCPUs at once (2,400 on request)",
      "1 job at once on macOS",
      "No limit on jobs at once",
      "Up to 6 hours a job",
      "Up to 16 vCPUs a job",
      "Up to 2 hours of run time a day",
    ]);
    expect(limitLines({ ...plan, caps: [cap("jobs", 20)], limits: "3 seats" })).toEqual([
      "20 jobs at once",
      "3 seats",
    ]);
    expect(limitLines({ ...plan, limits: "40 vCPU" }, "At once")).toEqual(["At once: 40 vCPU"]);
    expect(limitLines(plan)).toEqual([]);
  });

  it("counts only the allowances that come back each month", () => {
    const allowances = [
      { usd: 5, every: "once" },
      { usd: 20, every: "month" },
      { usd: 1 },
    ] as const;
    expect(monthlyAllowances({ name: "Free", included: "", allowances })).toEqual(
      allowances.slice(1),
    );
  });
});

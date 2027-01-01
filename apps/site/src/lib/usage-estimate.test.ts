import { describe, expect, test } from "vitest";
import { estimateUsage, usageDollars } from "./usage-estimate";

describe("integration usage estimate", () => {
  test("only counts the share routed to the provider against plan credit", () => {
    const result = estimateUsage(6000, 30, 0.00175, 2);
    expect(result.routed).toBe(1800);
    expect(result.other).toBe(4200);
    expect(usageDollars(result.amount)).toBe("$3.15");
  });

  test("scales Blacksmith's allowance by runner size and stops at zero", () => {
    expect(estimateUsage(6000, 30, 0.004, 2, 3000).amount).toBe(0);
    const larger = estimateUsage(6000, 30, 0.008, 4, 3000);
    expect(larger.free).toBe(1500);
    expect(larger.paid).toBe(300);
    expect(usageDollars(larger.amount)).toBe("$2.40");
    expect(estimateUsage(6000, 30, 0.008, 4).paid).toBe(1800);
  });

  test("distinguishes zero minutes from usage that costs less than a cent", () => {
    expect(usageDollars(estimateUsage(100, 0, 0.0025, 2).amount)).toBe("$0.00");
    expect(usageDollars(estimateUsage(100, 1, 0.0025, 2).amount)).toBe("< $0.01");
  });
});

import { expect, test } from "vitest";
import type { GroundboxAccount } from "../connections/billing/groundbox.ts";
import { groundbox } from "./groundbox.ts";

const limits = (changes: Partial<GroundboxAccount> = {}) =>
  groundbox.limitsFor(
    {
      team: "acme",
      plan: "free",
      status: "active",
      freeMinutes: { included: 3000, used: 1200, left: 1800, periodStart: null, resetsAt: null },
      planEndsAt: null,
      balanceUsd: 5,
      ciSpentUsd: 0,
      caps: { dailyUsd: null, spentTodayUsd: 0, monthlyUsd: null, spentThisMonthUsd: 0 },
      ...changes,
    },
    { repo: "acme/app", label: "groundbox-2vcpu" },
  );

test("gives Groundbox's own count of the free minutes, with no runway to leave", () => {
  expect(limits().freeMinutes).toEqual({
    status: "ok",
    accountLogin: "acme",
    quotaMinutes: 3000,
    usedMinutes: 1200,
    burnRatePerHour: null,
  });
  expect(limits({ freeMinutes: null }).freeMinutes).toBeUndefined();
});

test("holds jobs of a held or suspended account", () => {
  expect(limits().held).toBeUndefined();
  expect(limits({ status: "held" }).held).toEqual({ reason: "account_held" });
  expect(limits({ status: "suspended" }).held).toEqual({ reason: "account_suspended" });
});

test("holds jobs at a daily or monthly spend cap set in Groundbox", () => {
  const caps = { dailyUsd: 2, spentTodayUsd: 2, monthlyUsd: null, spentThisMonthUsd: 9 };
  expect(limits({ caps }).held).toEqual({ reason: "spend_cap" });
  const monthly = { dailyUsd: null, spentTodayUsd: 1, monthlyUsd: 20, spentThisMonthUsd: 19.5 };
  expect(limits({ caps: monthly }).held).toBeUndefined();
  expect(limits({ caps: { ...monthly, spentThisMonthUsd: 20 } }).held).toEqual({
    reason: "spend_cap",
  });
});

test("holds jobs on Free with no free minutes and no credit left", () => {
  const out = { included: 3000, used: 3000, left: 0, periodStart: null, resetsAt: null };
  expect(limits({ freeMinutes: out, balanceUsd: 0 }).held).toEqual({ reason: "out_of_credit" });
  // Credit left still pays for jobs, and a paid plan bills past them.
  expect(limits({ freeMinutes: out, balanceUsd: 1.2 }).held).toBeUndefined();
  expect(limits({ freeMinutes: out, balanceUsd: 0, plan: "monthly" }).held).toBeUndefined();
});

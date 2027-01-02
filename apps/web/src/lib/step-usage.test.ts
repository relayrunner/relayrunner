import type { RunnerStep } from "@relayrunner/runner-order";
import { describe, expect, test } from "vitest";
import type { AccountUsage } from "./actions-usage";
import type { FreeMinutes } from "./free-minutes";
import { sampleFreeMinutes } from "./sample/free-minutes.ts";
import { stepUsage } from "./step-usage";

const account: AccountUsage = {
  installationId: 1,
  accountLogin: "acme",
  accountType: "Organization",
  status: "ok",
  reason: null,
  plan: "team",
  quotaMinutes: 3000,
  usedMinutes: 1200,
  grossAmount: 0,
  netAmount: 0,
  overageAmount: 0,
  burnRatePerHour: null,
  budget: null,
  cycleStart: "2026-11-01",
  readAt: null,
  spendApp: true,
  enterprise: null,
};
const now = Date.parse("2026-11-16T00:00:00Z");

const usage = (
  step: RunnerStep,
  has: { account?: AccountUsage | null; free?: FreeMinutes | null; month?: object } = {},
) =>
  stepUsage(step, {
    account: has.account === undefined ? account : has.account,
    machines: null,
    free: has.free ?? null,
    spend: has.month ? { month: has.month, totals: {} } : null,
    now,
  });

describe("a limit in minutes", () => {
  test("reads as the minutes it stops at, and the bar ends there", () => {
    expect(usage({ key: "github", limit: { percent: 100 } })).toMatchObject({
      used: "1,200",
      limit: "3,000 min/mo",
      bar: { used: 1200, of: 3000 },
    });
    expect(usage({ key: "github", limit: { percent: 80 } })).toMatchObject({
      limit: "2,400 min/mo",
      bar: { of: 2400 },
    });
    expect(usage({ key: "github", limit: { percent: 100, minutes: 1500 } })).toMatchObject({
      limit: "1,500 min/mo",
      bar: { of: 1500 },
    });
  });

  test("has no number or bar while GitHub's minutes can't be read", () => {
    const unread = { ...account, status: "not_available" as const, quotaMinutes: null };
    expect(usage({ key: "github", limit: { percent: 80 } }, { account: unread })).toMatchObject({
      used: null,
      bar: null,
      limit: "80% of min",
    });
  });
});

test("a dollar limit counts dollars", () => {
  const step: RunnerStep = { key: "ubicloud", spendLimit: { usd: 50 } };
  expect(usage(step, { month: { ubicloud: 12.4 } })).toMatchObject({
    used: "$12.40",
    limit: "$50/mo",
    bar: { used: 12.4, of: 50 },
  });
  const once: RunnerStep = { key: "ubicloud", spendLimit: { usd: 50, once: true } };
  expect(usage(once)).toMatchObject({ limit: "$50 total" });
  // Spend that couldn't be read isn't $0.
  expect(usage(step)).toMatchObject({ used: null, bar: null, limit: "$50/mo" });
});

describe("no limit", () => {
  test("has no bar", () => {
    expect(usage({ key: "depot" }, { month: { depot: 2.11 } })).toMatchObject({
      used: "$2.11",
      bar: null,
      limit: "No limit",
    });
  });

  test("counts GitHub's included minutes, then what it bills", () => {
    expect(usage({ key: "github" })).toMatchObject({ used: "1,200 min", bar: null });
    const past = { ...account, usedMinutes: 3400, overageAmount: 2.4, netAmount: 2.4 };
    expect(usage({ key: "github" }, { account: past })).toMatchObject({ used: "$2.40", bar: null });
  });
});

test("a provider that isn't connected asks for it", () => {
  const free = sampleFreeMinutes("blacksmith", false);
  expect(usage({ key: "blacksmith" }, { free })).toMatchObject({ used: null, connect: true });
});

test("Self-hosted says nothing until its machines load", () => {
  expect(usage({ key: "machine" })).toMatchObject({ used: null, bar: null, limit: "—" });
});

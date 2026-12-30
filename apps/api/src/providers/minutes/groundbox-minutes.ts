// The dashboard's free minutes on Groundbox, and whether Groundbox is holding jobs.
import type { ProviderHeld } from "@relayrunner/activity";
import { FREE_MINUTES, monthAfter, nextReset, periodStart } from "@relayrunner/runner-order";
import type { GroundboxAccount } from "../connections/billing/groundbox.ts";
import { groundboxHeld } from "../limits/groundbox.ts";
import type { AccountReading, Unreadable } from "../limits/types.ts";

export type GroundboxReading = AccountReading<GroundboxAccount>;

/** The dashboard's view: the free minutes in the same shape as Blacksmith's, and any hold. */
export interface GroundboxMinutesView {
  status: "ok" | "not_available";
  reason: Unreadable | "no_free_minutes" | null;
  accountLogin: string;
  quotaMinutes: number;
  usedMinutes: number;
  burnRatePerHour: null;
  cycleStart: string;
  // When Groundbox says the free minutes start over, or the 1st when it doesn't (ISO).
  resetsAt: string;
  // The date is the provider's own, so no reset day set here moves it.
  resetReported?: true;
  syncedAt: string | null;
  held: ProviderHeld["reason"] | null;
  ciSpentUsd: number | null;
  // The team's Groundbox plan (free, monthly, annual, sponsored) and its credit left in dollars,
  // so a team without free minutes can be told which plan it's on and what pays for its jobs.
  plan: string | null;
  balanceUsd: number | null;
}

export function groundboxMinutesView(
  reading: GroundboxReading,
  now = Date.now(),
): GroundboxMinutesView {
  const base = {
    accountLogin: "",
    quotaMinutes: FREE_MINUTES.groundbox,
    usedMinutes: 0,
    burnRatePerHour: null,
    cycleStart: periodStart(now).toISOString(),
    resetsAt: nextReset(now).toISOString(),
    syncedAt: null,
    held: null,
    ciSpentUsd: null,
    plan: null,
    balanceUsd: null,
  };
  if (!reading.ok) return { ...base, status: "not_available", reason: reading.reason };
  const { account } = reading;
  const view = {
    ...base,
    accountLogin: account.team ?? "",
    syncedAt: new Date(reading.readAt).toISOString(),
    held: groundboxHeld(account)?.reason ?? null,
    ciSpentUsd: account.ciSpentUsd,
    plan: account.plan,
    balanceUsd: account.balanceUsd,
  };
  const free = account.freeMinutes;
  if (!free) return { ...view, status: "not_available", reason: "no_free_minutes" };
  return {
    ...view,
    status: "ok",
    reason: null,
    quotaMinutes: free.included,
    usedMinutes: free.used,
    cycleStart: free.periodStart ?? view.cycleStart,
    resetsAt: free.resetsAt ?? monthAfter(free.periodStart) ?? view.resetsAt,
    resetReported: true,
  };
}

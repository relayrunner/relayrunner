// The dashboard's free minutes on Avrea, or why there's no count.
import { FREE_MINUTES, monthAfter, nextReset, periodStart } from "@relayrunner/runner-order";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import type { AvreaAccount } from "../limits/avrea.ts";
import type { AccountReading, Unreadable } from "../limits/types.ts";

/** The dashboard's free minutes for Avrea (GET /api/providers/avrea/minutes). */
export interface AvreaMinutesView extends MinutesUsage {
  reason: Unreadable | "no_free_minutes" | null;
  cycleStart: string;
  // When Avrea's billing period ends and the credit starts over (ISO).
  resetsAt: string;
  // The date is the provider's own, so no reset day set here moves it.
  resetReported?: true;
  syncedAt: string | null;
}

/** The Router's Avrea count, or why there isn't one. */
export function avreaMinutesView(
  reading: AccountReading<AvreaAccount>,
  now = Date.now(),
): AvreaMinutesView {
  const base = {
    accountLogin: "",
    quotaMinutes: FREE_MINUTES.avrea,
    usedMinutes: 0,
    burnRatePerHour: null,
    cycleStart: periodStart(now).toISOString(),
    resetsAt: nextReset(now).toISOString(),
    syncedAt: null,
  };
  if (!reading.ok) return { ...base, status: "not_available", reason: reading.reason };
  const view = { ...base, syncedAt: new Date(reading.readAt).toISOString() };
  const free = reading.account.freeMinutes;
  if (!free) return { ...view, status: "not_available", reason: "no_free_minutes" };
  return {
    ...view,
    status: "ok",
    reason: null,
    quotaMinutes: free.total,
    usedMinutes: free.used,
    cycleStart: free.periodStart ?? view.cycleStart,
    resetsAt: monthAfter(free.periodStart) ?? view.resetsAt,
    resetReported: true,
  };
}

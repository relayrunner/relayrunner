// Free minutes RelayRunner counts itself, for the Checklane and Jog steps' minutes limits: like
// Blacksmith's (src/providers/minutes/blacksmith-minutes.ts), a step with `limit` takes a job only
// while there's room left in the provider's free minutes this month. Checklane has no API that says
// what's left, and Jog's (src/providers/limits/jog.ts) can only be read once it's
// connected, so the count comes from what RelayRunner sees itself: every finished job on the
// provider for the GitHub account, from the workflow_job webhooks, at list price
// (provider_spend_month, src/providers/prices/provider-spend.ts). That includes jobs that didn't go
// through a relay, in every repo the RelayRunner App is installed on. Jobs in repos without the App
// aren't seen, and both bill a machine's boot and shutdown, which GitHub's job times leave out, so
// the count runs a little behind theirs.
//
// Both bill by the second (billedBySecond in their provider.json), so the spend counts their jobs to
// the second. Both count free minutes in 2-vCPU minutes, a bigger runner's minute using its size's share, so a
// month's list-price spend over the 2-vCPU minute price is the free minutes used. Checklane bills
// the same rate per vCPU at every size, so that's exact. Jog's 8, 16 and 32 vCPU runners cost a
// little less per vCPU (8% at 8 vCPU), so their minutes count a little short; Jog Max costs twice
// and uses free minutes twice as fast, which the spend already says. Their month is the UTC
// calendar month, or starts on the day someone set for the provider (reset-days.ts).
// https://checklane.sh/docs/billing/free-minutes, https://usejog.com/docs/runners/#billing
import { FREE_MINUTES, nextReset, periodStart } from "@relayrunner/runner-order";
import { twoVcpuMinute } from "@relayrunner/providers";
import type { Db } from "../../db/index.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import { loadPriceBook } from "../prices/prices.ts";
import { spendSince } from "../prices/provider-spend.ts";
import { type JogAccount, jogFreeMinutes } from "../limits/jog.ts";
import type { AccountReading } from "../limits/types.ts";
import { resetDay } from "./reset-days.ts";

/** The providers whose free minutes RelayRunner counts from their jobs' spend. */
export type SpendMinutesProvider = "checklane" | "jog";

export interface SpendMinutes extends MinutesUsage {
  // Always counted: there's no connection to miss. Matches the other providers' shape.
  reason: null;
  // The month the count is for (UTC midnight, ISO).
  cycleStart: string;
  // When the free minutes start over (ISO).
  resetsAt: string;
  // The date is the provider's own, so no reset day set here moves it (a connected Jog).
  resetReported?: true;
  syncedAt: null;
}

/** A GitHub account's free minutes on `provider` this month, from its finished jobs there. */
export async function spendMinutes(
  db: Db,
  installationId: number,
  provider: SpendMinutesProvider,
  now = Date.now(),
): Promise<SpendMinutes> {
  const [day, book] = await Promise.all([
    resetDay(db, installationId, provider),
    loadPriceBook(db),
  ]);
  const start = periodStart(now, day);
  const { account, spentUsd } = await spendSince(db, installationId, provider, start);
  const perMinute = twoVcpuMinute(provider, book, now);
  return {
    status: "ok",
    reason: null,
    accountLogin: account,
    quotaMinutes: FREE_MINUTES[provider],
    usedMinutes: perMinute ? spentUsd / perMinute : 0,
    burnRatePerHour: null,
    cycleStart: start.toISOString(),
    resetsAt: nextReset(now, day).toISOString(),
    syncedAt: null,
  };
}

/** The dashboard's free minutes for Jog: its own count when a connection gave one, else ours. */
export function jogMinutesView(
  reading: AccountReading<JogAccount>,
  estimate: SpendMinutes,
  now = Date.now(),
): SpendMinutes {
  const reported = reading.ok && jogFreeMinutes(reading.account);
  if (!reported) return estimate;
  return {
    ...estimate,
    accountLogin: reported.accountLogin || estimate.accountLogin,
    quotaMinutes: reported.quotaMinutes,
    usedMinutes: reported.usedMinutes,
    // Jog counts the UTC calendar month, whatever day is set for its spend limit.
    cycleStart: periodStart(now).toISOString(),
    resetsAt: nextReset(now).toISOString(),
    resetReported: true,
  };
}

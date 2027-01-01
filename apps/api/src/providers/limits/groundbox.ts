// A Groundbox account's holds and free minutes. The Free plan includes $10 of usage a
// month, which Groundbox reports as 3,000 free minutes, and holds jobs once that and any credit run
// out; any plan holds jobs at the spend caps set in Groundbox's dashboard, or while Groundbox holds
// or suspends the account.
import type { ProviderHeld } from "@relayrunner/activity";
import { type GroundboxAccount, groundboxAccount } from "../connections/billing/groundbox.ts";
import type { ProviderLimits } from "./types.ts";

export const groundbox: ProviderLimits<GroundboxAccount> = {
  // Credit and free minutes only move as jobs finish.
  reuseMs: 60_000,

  readAccount: groundboxAccount,

  limitsFor(account) {
    const { team, freeMinutes } = account;
    return {
      held: groundboxHeld(account),
      ...(freeMinutes && {
        freeMinutes: {
          status: "ok",
          accountLogin: team ?? "",
          quotaMinutes: freeMinutes.included,
          usedMinutes: freeMinutes.used,
          // Groundbox's own count, with no billing lag to leave runway for.
          burnRatePerHour: null,
        },
      }),
    };
  },

  // The Overview counts the Free plan's minutes without reading Groundbox.
  planOf: ({ plan }) => plan,
};

/** Why Groundbox would hold a job now. */
export function groundboxHeld({
  status,
  caps,
  plan,
  freeMinutes,
  balanceUsd,
}: GroundboxAccount): ProviderHeld | undefined {
  if (status === "suspended") return { reason: "account_suspended" };
  if (status === "held") return { reason: "account_held" };
  if (
    caps &&
    ((caps.dailyUsd !== null && caps.spentTodayUsd >= caps.dailyUsd) ||
      (caps.monthlyUsd !== null && caps.spentThisMonthUsd >= caps.monthlyUsd))
  )
    return { reason: "spend_cap" };
  // Free holds jobs once the free minutes and the credit are both gone.
  if (
    plan === "free" &&
    freeMinutes &&
    freeMinutes.left <= 0 &&
    balanceUsd !== null &&
    balanceUsd <= 0
  )
    return { reason: "out_of_credit" };
  return undefined;
}

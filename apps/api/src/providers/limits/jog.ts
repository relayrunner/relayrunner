// A Jog account's credit and free minutes. Out of credit, Jog fails a job before its first step
// (JOG-102) and never hands it back, and its free minutes only count while the account has credit
// (https://usejog.com/docs/runners.md). Without a reading, a minutes limit goes by RelayRunner's own
// count (src/providers/minutes/spend-minutes.ts).
import { type JogBalance, jogBalance } from "../connections/billing/jog.ts";
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import type { ProviderLimits } from "./types.ts";

export interface JogAccount {
  balance: JogBalance;
  /** The GitHub account the connection reads. */
  organization: string;
}

export const jog: ProviderLimits<JogAccount> = {
  // Credit and free minutes only move as jobs finish.
  reuseMs: 60_000,

  readAccount: async (ctx) => ({
    balance: await jogBalance(ctx),
    organization: ctx.options.organization ?? "",
  }),

  limitsFor(account) {
    const { availableUsd, creditLineUsd } = account.balance;
    return {
      ...(availableUsd !== null &&
        availableUsd + creditLineUsd <= 0 && { held: { reason: "out_of_credit" } }),
      freeMinutes: jogFreeMinutes(account),
    };
  },
};

export const jogFreeMinutes = ({ balance, organization }: JogAccount): MinutesUsage | undefined =>
  balance.freeMinutes
    ? {
        status: "ok",
        accountLogin: organization,
        quotaMinutes: balance.freeMinutes.month,
        usedMinutes: balance.freeMinutes.used,
        // Jog's own count, with no billing lag to leave runway for.
        burnRatePerHour: null,
      }
    : undefined;

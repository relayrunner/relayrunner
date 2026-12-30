// An Avrea account's free tier: $12 of credit a month, which a minutes limit counts as 3,000 2-vCPU
// minutes. Avrea's own number is the only one used: the credit also pays for Git Mirroring and other
// usage RelayRunner never sees, so without a reading the step goes on taking jobs.
import type { MinutesUsage } from "../../routing/minutes-rule.ts";
import { type AvreaFreeMinutes, avreaFreeMinutes } from "../connections/billing/avrea.ts";
import type { ProviderLimits } from "./types.ts";

export interface AvreaAccount {
  freeMinutes: AvreaFreeMinutes | null;
}

export const avrea: ProviderLimits<AvreaAccount> = {
  // Free minutes only move as jobs finish.
  reuseMs: 60_000,

  readAccount: async (ctx) => ({ freeMinutes: await avreaFreeMinutes(ctx) }),

  limitsFor: ({ freeMinutes }) => ({
    freeMinutes: freeMinutes ? minutesOf(freeMinutes) : undefined,
  }),
};

const minutesOf = ({ total, used }: AvreaFreeMinutes): MinutesUsage => ({
  status: "ok",
  // A service token names no account, and the connection is the workspace's own.
  accountLogin: "",
  quotaMinutes: total,
  usedMinutes: used,
  // Avrea's own count, with no billing lag to leave runway for.
  burnRatePerHour: null,
});

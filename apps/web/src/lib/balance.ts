// The workspace's prepaid balance (apps/api/src/routes/balance.ts), behind the `provider-api` flag.
import type {
  AutoTopUp,
  Balance,
  BalanceLedger,
  LedgerAdjustment,
  LedgerCharge,
  LedgerEntry,
  LedgerHold,
  LedgerTopUp,
  SpendMonth,
  SpendRow,
} from "@relayrunner/api-types";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api";

export type {
  AutoTopUp,
  Balance,
  BalanceLedger,
  LedgerAdjustment,
  LedgerCharge,
  LedgerEntry,
  LedgerHold,
  LedgerTopUp,
  SpendMonth,
  SpendRow,
};

export const readBalance = () => api<Balance>("/balance");

/** What the workspace's provider jobs cost in a UTC month (YYYY-MM), this one when left out. */
export const readSpend = (month?: string) =>
  api<SpendMonth>(month ? `/balance/spend?month=${encodeURIComponent(month)}` : "/balance/spend");

/**
 * Partner providers the balance can't cover, for the Router's steps. Empty when it can't be read,
 * such as for members, who can't see the balance.
 */
export const lowBalanceQuery = queryOptions({
  queryKey: ["balance", "low-for"],
  queryFn: () =>
    readBalance()
      .then(({ lowFor }) => lowFor)
      .catch((): string[] => []),
  staleTime: 30_000,
});

/**
 * A page of the workspace's top-ups and charges, newest first; `before` is the previous page's
 * `next`.
 */
export const readLedger = (before?: string) =>
  api<BalanceLedger>(
    before === undefined
      ? "/balance/ledger"
      : `/balance/ledger?before=${encodeURIComponent(before)}`,
  );

/** Opens Stripe Checkout for a top-up of `amountUsd` whole dollars. Answers its URL. */
export const startTopUp = (amountUsd: number) =>
  api<{ url: string }>("/balance/top-up", {
    method: "POST",
    body: JSON.stringify({ amountUsd }),
  });

/** Asks the API to check a Checkout payment now, in case its webhook is late. */
export const confirmTopUp = (sessionId: string) =>
  api<{ credited: boolean }>("/balance/confirm", {
    method: "POST",
    body: JSON.stringify({ sessionId }),
  });

/** Saves auto top-up's on/off, threshold and amount, in whole dollars. Answers it as saved. */
export const saveAutoTopUp = (settings: {
  enabled: boolean;
  thresholdUsd: number;
  amountUsd: number;
}) => api<AutoTopUp>("/balance/auto-top-up", { method: "PUT", body: JSON.stringify(settings) });

/** Opens Stripe Checkout to save a card for auto top-up. Answers its URL. */
export const startSaveCard = () =>
  api<{ url: string }>("/balance/card", { method: "POST", body: "{}" });

/** Back from saving a card: asks the API to keep it now, in case its webhook is late. */
export const confirmSavedCard = (sessionId: string) =>
  api<AutoTopUp>("/balance/card/confirm", {
    method: "POST",
    body: JSON.stringify({ sessionId }),
  });

/** Forgets the saved card and turns auto top-up off. */
export const removeSavedCard = () => api<AutoTopUp>("/balance/card", { method: "DELETE" });

/**
 * Millionths of a dollar in dollars, such as $25.00. Whole cents show two decimals, and anything
 * finer shows as many as it needs, up to the micro-dollar, so a charge of 5,400 micros reads
 * $0.0054 rather than rounding to $0.01 or $0.00.
 */
export const formatMicros = (micros: number) =>
  (micros / 1_000_000).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });

/**
 * A ledger amount with its sign, such as +$25.00 for a top-up or -$0.0036 for a charge, at the
 * same precision as formatMicros. A free charge reads $0.00.
 */
export const formatSignedMicros = (micros: number) =>
  (micros / 1_000_000).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
    signDisplay: "exceptZero",
  });

/** How long a provider billed a runner for, such as 0s, 45s, 2m 5s or 1h 3m. */
export function formatBilledSeconds(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

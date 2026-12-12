// The workspace's prepaid balance (apps/api/src/routes/balance.ts), behind the `provider-api` flag.
import type { Balance } from "@relayrunner/api-types";
import { api } from "@/lib/api";

export type { Balance };

export const readBalance = () => api<Balance>("/balance");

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

/** Millionths of a dollar as dollars and cents, such as $25.00. */
export const formatMicros = (micros: number) =>
  (micros / 1_000_000).toLocaleString("en-US", { style: "currency", currency: "USD" });

import type { Logger } from "@relayrunner/log";

/** What billing logs. The API's logger takes these events (API_EVENTS in apps/api/src/log.ts). */
export const BILLING_EVENTS = [
  "stripe.event_received",
  "stripe.event_failed",
  "stripe.signature_invalid",
  "stripe.subscription_unmatched",
  "balance.credited",
  "balance.adjusted",
  "balance.granted",
  "balance.top_up_mismatch",
  "balance.top_up_no_workspace",
] as const;
export type BillingEvent = (typeof BILLING_EVENTS)[number];

/** The logger the API passes in. */
export type BillingLog = Pick<Logger<BillingEvent>, "info" | "warn" | "error">;

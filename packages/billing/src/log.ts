/** What billing logs. The API's logger takes these events (apps/api/src/log.ts). */
export type BillingEvent =
  | "stripe.event_received"
  | "stripe.event_failed"
  | "stripe.signature_invalid";

type Write = (event: BillingEvent, msg: string, fields?: Record<string, unknown>) => void;

/** The logger the API passes in. */
export interface BillingLog {
  info: Write;
  warn: Write;
  error: Write;
}

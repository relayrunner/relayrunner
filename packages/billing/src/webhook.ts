/**
 * Stripe's webhook events: checks the signature, records each event once, and hands it to the
 * handler for its type. There are no handlers yet, so every event is recorded and acknowledged.
 *
 * Stripe delivers at least once, out of order, and retries a failed delivery for up to three days.
 * So a handler must be safe to run again, an event already processed is skipped, and a handler that
 * throws makes the endpoint answer 500 to get the delivery retried.
 */
import { AppError } from "@relayrunner/errors";
import type { BillingLog } from "./log.ts";
import {
  readSecret,
  stripeClient,
  type StripeEvent,
  type StripeSecrets,
  webhookCrypto,
} from "./stripe.ts";

/** Checks the `Stripe-Signature` header against STRIPE_WEBHOOK_SECRET and parses the event. */
export async function verifyStripeEvent(
  secrets: StripeSecrets,
  payload: string,
  signature: string | undefined,
  log: BillingLog,
): Promise<StripeEvent> {
  const secret = await readSecret(secrets.STRIPE_WEBHOOK_SECRET);
  if (!secret) throw new AppError("STRIPE_NOT_CONFIGURED");
  const stripe = await stripeClient(secrets);
  if (!signature) throw new AppError("STRIPE_SIGNATURE_INVALID");
  try {
    return await stripe.webhooks.constructEventAsync(
      payload,
      signature,
      secret,
      undefined,
      webhookCrypto,
    );
  } catch (error) {
    log.warn("stripe.signature_invalid", "stripe webhook signature check failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    throw new AppError("STRIPE_SIGNATURE_INVALID");
  }
}

/** A received event, as the store keeps it. The payload stays in Stripe. */
export interface ReceivedStripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  /** The id of the object the event is about, when it has one. */
  objectId: string | null;
  stripeCreatedAt: Date;
  receivedAt: Date;
}

/** Where received events are recorded, one per event id. */
export interface StripeEventStore {
  /** Records the event unless it's already there; answers whether an earlier delivery processed it. */
  record(event: ReceivedStripeEvent): Promise<{ processed: boolean }>;
  /** Saves why the handler failed, leaving the event unprocessed so Stripe's retry runs it. */
  failed(id: string, error: string): Promise<void>;
  processed(id: string): Promise<void>;
}

export type StripeHandler = (event: StripeEvent) => Promise<void>;

export type HandleResult = "processed" | "duplicate";

/**
 * Records the event and runs its handler, unless an earlier delivery already processed it. A type
 * with no handler is recorded and acknowledged. Throws when the handler does, after saving the
 * error, so the delivery is retried.
 */
export async function handleStripeEvent(
  event: StripeEvent,
  {
    store,
    log,
    handlers = {},
    now = new Date(),
  }: {
    store: StripeEventStore;
    log: BillingLog;
    handlers?: Partial<Record<string, StripeHandler>>;
    now?: Date;
  },
): Promise<HandleResult> {
  const object = event.data.object as { id?: unknown };
  const { processed } = await store.record({
    id: event.id,
    type: event.type,
    livemode: event.livemode,
    objectId: typeof object.id === "string" ? object.id : null,
    stripeCreatedAt: new Date(event.created * 1000),
    receivedAt: now,
  });
  if (processed) return "duplicate";

  const handler = handlers[event.type];
  const fields = { eventId: event.id, type: event.type, livemode: event.livemode };
  try {
    await handler?.(event);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await store.failed(event.id, message.slice(0, 500));
    log.error("stripe.event_failed", "stripe event handler failed", { ...fields, error });
    throw error;
  }
  await store.processed(event.id);
  log.info("stripe.event_received", "stripe event processed", {
    ...fields,
    handled: Boolean(handler),
  });
  return "processed";
}

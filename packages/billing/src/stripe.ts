/**
 * The one place the API talks to Stripe from. Stripe's SDK runs on Workers with its fetch HTTP
 * client and Web Crypto, so nothing here needs Node.
 *
 * The SDK pins the API version it was built for (`STRIPE_API_VERSION`); upgrading the package is
 * how we move to a newer version, and the webhook endpoint in Stripe should be set to the same one.
 */
import Stripe from "stripe";
import { AppError } from "@relayrunner/errors";

export type StripeMode = "test" | "live";
export type StripeEvent = Stripe.Event;
export const STRIPE_API_VERSION = Stripe.API_VERSION;

/** A Secrets Store binding, as Workers hands it over. */
export interface Secret {
  get(): Promise<string>;
}

/** The Stripe secrets, from the Secrets Store: the API key and the webhook's signing secret. */
export interface StripeSecrets {
  STRIPE_SECRET_KEY?: Secret;
  STRIPE_WEBHOOK_SECRET?: Secret;
}

/**
 * Which Stripe mode a key belongs to, from its prefix: sandbox and test keys are `sk_test_` or
 * `rk_test_`, live keys `sk_live_` or `rk_live_`. Null for anything else.
 */
export function stripeMode(key: string | null | undefined): StripeMode | null {
  const match = key?.match(/^(?:sk|rk)_(test|live)_/);
  return match ? (match[1] as StripeMode) : null;
}

/**
 * Reads a secret from the Secrets Store. Null when the binding is missing or the secret hasn't
 * been created yet, which the store reports by throwing.
 */
export async function readSecret(secret: Secret | undefined): Promise<string | null> {
  if (!secret) return null;
  try {
    return (await secret.get()) || null;
  } catch {
    return null;
  }
}

/** A Stripe client, or STRIPE_NOT_CONFIGURED when STRIPE_SECRET_KEY isn't set or isn't a key. */
export async function stripeClient(
  secrets: Pick<StripeSecrets, "STRIPE_SECRET_KEY">,
  fetchFn?: typeof fetch,
): Promise<Stripe> {
  const key = await readSecret(secrets.STRIPE_SECRET_KEY);
  if (!key || !stripeMode(key)) throw new AppError("STRIPE_NOT_CONFIGURED");
  return new Stripe(key, {
    httpClient: Stripe.createFetchHttpClient(fetchFn),
    // A failed call retries twice, with Stripe's idempotency keys, so a retry never repeats a write.
    maxNetworkRetries: 2,
    appInfo: { name: "RelayRunner", url: "https://relayrunner.dev" },
  });
}

/** Verifies webhook signatures with Web Crypto, which the Workers runtime has. */
export const webhookCrypto = Stripe.createSubtleCryptoProvider();

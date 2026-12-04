/**
 * The one place the API talks to Stripe from (docs/stripe.md). Stripe's SDK runs on Workers with its
 * fetch HTTP client and Web Crypto, so nothing here needs Node.
 *
 * The SDK pins the API version it was built for (`Stripe.API_VERSION`); upgrading the package is
 * how we move to a newer version, and the webhook endpoint in Stripe should be set to the same one.
 */
import Stripe from "stripe";
import { AppError } from "@relayrunner/errors";
import type { Env } from "../env.ts";

export type StripeMode = "test" | "live";

/**
 * Which Stripe mode a key belongs to, from its prefix: sandbox and test keys are `sk_test_` or
 * `rk_test_`, live keys `sk_live_` or `rk_live_`. Null for anything else.
 */
export function stripeMode(key: string | undefined): StripeMode | null {
  const match = key?.match(/^(?:sk|rk)_(test|live)_/);
  return match ? (match[1] as StripeMode) : null;
}

/** A Stripe client, or STRIPE_NOT_CONFIGURED when STRIPE_SECRET_KEY isn't set or isn't a key. */
export function stripeClient(env: Pick<Env, "STRIPE_SECRET_KEY">, fetchFn?: typeof fetch): Stripe {
  const key = env.STRIPE_SECRET_KEY;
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

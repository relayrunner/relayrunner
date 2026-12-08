import {
  readSecret,
  STRIPE_API_VERSION,
  stripeClient,
  stripeMode,
  type StripeSecrets,
} from "./stripe.ts";

/** Whether Stripe is wired up, for the operator check (GET /api/admin/stripe). */
export interface StripeStatus {
  /** From the key's prefix; null when STRIPE_SECRET_KEY is unset or isn't a Stripe key. */
  mode: "test" | "live" | null;
  /** The API version the SDK sends; the webhook endpoint should use the same one. */
  apiVersion: string;
  /** Whether a call with the key worked, and Stripe's message when it didn't. */
  keyWorks: boolean;
  keyError: string | null;
  webhookSecretSet: boolean;
}

export async function stripeStatus(secrets: StripeSecrets): Promise<StripeStatus> {
  const key = await readSecret(secrets.STRIPE_SECRET_KEY);
  const mode = stripeMode(key);
  let keyWorks = false;
  let keyError: string | null = null;
  if (mode) {
    try {
      // The cheapest call a restricted key with Customers access can make.
      await (await stripeClient(secrets)).customers.list({ limit: 1 });
      keyWorks = true;
    } catch (error) {
      keyError = error instanceof Error ? error.message : String(error);
    }
  } else {
    keyError = key ? "Not a Stripe secret key." : "STRIPE_SECRET_KEY isn't set.";
  }
  return {
    mode,
    apiVersion: STRIPE_API_VERSION,
    keyWorks,
    keyError,
    webhookSecretSet: Boolean(await readSecret(secrets.STRIPE_WEBHOOK_SECRET)),
  };
}

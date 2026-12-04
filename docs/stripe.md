# Stripe

The API talks to Stripe through one client (`apps/api/src/stripe/client.ts`) and receives Stripe's events at one webhook endpoint (`apps/api/src/stripe/webhook.ts`). Nothing charges anyone yet: billing builds on these two pieces.

## What's here

- **Client.** `stripeClient(env)` returns a Stripe SDK client that uses `fetch`, so it runs on Workers. It throws `STRIPE_NOT_CONFIGURED` when `STRIPE_SECRET_KEY` is missing. The mode (sandbox or live) comes from the key's prefix.
- **API version.** The `stripe` package pins the API version it sends (`Stripe.API_VERSION`). To move to a newer version, upgrade the package, then set the webhook endpoint to the same version.
- **Webhook.** `POST /api/stripe/webhook` on the API Worker checks the `Stripe-Signature` header against `STRIPE_WEBHOOK_SECRET`, records the event in `stripe_event`, and runs the handler for its type from `STRIPE_HANDLERS`. There are no handlers yet, so each event is recorded and acknowledged.
  - Stripe delivers each event at least once, so a redelivery of an event that was already processed is acknowledged and skipped. Write handlers so running one twice does no harm.
  - A handler that throws makes the endpoint answer 500. The event keeps its error in `stripe_event.error`, and Stripe retries it with backoff for up to three days.
  - Until the signing secret is set, the endpoint answers 503, so Stripe keeps retrying instead of dropping events.
- **Admin check.** `GET /api/admin/stripe` (operators, behind Access) shows the key's mode, whether a call with it works, whether the signing secret is set, and the last 20 events the webhook recorded. Open `https://app.relayrunner.dev/api/admin/stripe` in a browser signed in to Access.

## Set up a Stripe sandbox

1. In the Stripe dashboard, open the RelayRunner sandbox.
2. Create a restricted key (Developers › API keys › Create restricted key). Give it **Write** on Customers, Checkout Sessions, SetupIntents, PaymentIntents and Customer portal, and **Read** on PaymentMethods and Charges. Billing needs those later; the admin check only lists customers.
3. Add a webhook endpoint (Developers › Webhooks › Add destination):
   - URL: `https://api.relayrunner.dev/api/stripe/webhook`
   - API version: the one `GET /api/admin/stripe` shows as `apiVersion`.
   - Events: pick any for now, such as `customer.created`. Billing will list the ones it handles.
4. Save both secrets on the `relayrunner-api` Worker:

   ```sh
   set -a; source .env; set +a
   cf workers secrets update relayrunner-api STRIPE_SECRET_KEY    # rk_test_...
   cf workers secrets update relayrunner-api STRIPE_WEBHOOK_SECRET # whsec_...
   ```

   Check the command with `cf cli search "worker secret"` and `--dry-run` first.

5. Open `/api/admin/stripe`. It should show `mode: "test"` and `keyWorks: true`. Send a test event from the endpoint's page in Stripe and reload: it shows up under `recentEvents`.

Live mode is the same steps with a live restricted key and a live webhook endpoint. Both secrets are replaced together, since the signing secret belongs to one endpoint in one mode.

## Locally

Put a sandbox key in `apps/api/.dev.vars` and forward events with the Stripe CLI:

```sh
stripe listen --forward-to http://localhost:8787/api/stripe/webhook
```

`stripe listen` prints a `whsec_...` signing secret: put it in `.dev.vars` as `STRIPE_WEBHOOK_SECRET`. `stripe trigger customer.created` sends an event through it.

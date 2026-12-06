# @relayrunner/billing

Payments code, kept apart from the rest of the API: the Stripe client, webhook signature checks,
event handling and the operator status check. Setup and operations are in [docs/stripe.md](../../docs/stripe.md).

The package doesn't touch D1, Worker bindings or the API's logger. The API passes in what it
needs (`apps/api/src/stripe-event-store.ts`):

- `StripeSecrets`: the two Secrets Store bindings.
- `StripeEventStore`: where received events are recorded (the `stripe_event` table).
- `BillingLog`: the API's logger.

Keep it that way, so this package can change on its own without reaching into the API.

# Stripe

The Stripe code lives in its own package, `packages/billing` (`@relayrunner/billing`): one client, the webhook's signature check and event handling, and the operator status check. The package doesn't touch D1 or Worker bindings; the API passes in its Secrets Store bindings, its logger, and an event store over the `stripe_event` table (`apps/api/src/stripe-event-store.ts`).

## What's here

- **Client.** `stripeClient(secrets)` returns a Stripe SDK client that uses `fetch`, so it runs on Workers. It throws `STRIPE_NOT_CONFIGURED` until `STRIPE_SECRET_KEY` exists in the Secrets Store. The mode (sandbox or live) comes from the key's prefix.
- **API version.** The `stripe` package pins the API version it sends (`STRIPE_API_VERSION`). To move to a newer version, upgrade the package, then set the webhook endpoint to the same version.
- **Webhook.** `POST /api/stripe/webhook` on the API Worker checks the `Stripe-Signature` header against `STRIPE_WEBHOOK_SECRET`, records the event in `stripe_event`, and runs the handler for its type, from the `handlers` the API passes to `handleStripeEvent` (`apps/api/src/billing.ts`). An event with no handler is recorded and acknowledged.
  - Stripe delivers each event at least once, so a redelivery of an event that was already processed is acknowledged and skipped. Write handlers so running one twice does no harm.
  - A handler that throws makes the endpoint answer 500. The event keeps its error in `stripe_event.error`, and Stripe retries it with backoff for up to three days.
  - Until the signing secret is set, the endpoint answers 503, so Stripe keeps retrying instead of dropping events.
- **Admin check.** `GET /api/admin/stripe` (operators, behind Access) shows the key's mode, whether a call with it works, whether the signing secret is set, and the last 20 events the webhook recorded. Open `https://app.relayrunner.dev/api/admin/stripe` in a browser signed in to Access.

## Plans

Each workspace is on a plan, and the plan sets its relay limits and monthly job cap. The plans and their limits are in `packages/billing/src/plans.ts`: free allows 10,000 relays a day and paid 25,000, both at 600 a minute, and neither has a monthly job cap. Paid's daily limit is soft: jobs keep routing past it, and the ops Slack gets one ping a day. To stop a workspace at a number, set its own limits with `set_usage_limits`. The `workspace_plan` table records which plan each workspace is on, and a workspace with no row is on free. An operator can set a plan with the `set_plan` action on the operator MCP server; pass `ends_at` to give a trial that ends on its own. A Stripe subscription also sets it (see below). Limits an operator sets with `set_usage_limits` replace the plan's until they go back to defaults.

Each workspace also has a usage meter for the current UTC month (`apps/api/src/usage-meter.ts`). It tracks three numbers:

- **Relays.** The Router counts these as it answers them.
- **Routed jobs.** The Router counts the picks it sent to a runner.
- **Stored jobs.** Every finished job, routed or not.

`GET /api/usage/plan` answers the workspace's plan, the limits it counts against, and the meter. The hourly signals task saves the month's totals in `workspace_usage_month` once a day, along with the month before's final totals.

## Checkout and subscriptions

Behind the `billing` feature flag, owners and admins see **Upgrade**, with the paid plan's daily limit, and **Manage billing** on Billing › Plan. The dashboard never shows a price: Checkout does. The email about passing the daily limit offers the paid plan to workspaces on free that the flag is on for (so turn it on by workspace or for everyone, since a rule on users or a percentage can disagree with the email), and points everyone else to Feedback.

- **Prices.** Stripe owns prices; the code owns limits. Each paid plan's price carries its plan id from `plans.ts` (`paid`) twice. The lookup key tells Checkout which price new subscribers get, and `metadata.plan` tells the webhook which plan a subscription pays for. Checkout refuses a price whose metadata doesn't match. To change a price, create a new one with the same `metadata.plan` and move the lookup key to it (`transfer_lookup_key`). Existing subscribers keep their old price, and its metadata keeps them on the plan. The site states the Paid price on its Pricing page (`apps/site/src/content/docs/docs/reference/pricing.md`), in the FAQ and in the home page's structured data, so change those with it.
- **Customers.** `POST /api/billing/checkout` creates one Stripe customer per workspace on first use (saved in `workspace_billing`) and answers a Checkout Session URL. `POST /api/billing/portal` answers a customer portal URL. Both return to `/settings/plan`.
- **Trials.** During a trial an operator gave with `set_plan`, Billing › Plan shows **Subscribe** instead of **Upgrade**, and a bar over every other page says when the trial ends. Checkout sets the subscription's `trial_end` to the trial's end, so the workspace keeps its remaining free days and the first payment is when they run out. Stripe needs that to be at least 48 hours away, so someone who subscribes in the last two days pays right away and their paid month starts then. The subscription replaces the trial: canceling before the first payment still leaves the workspace on Paid until the trial's end date. Checkout refuses a workspace that already has a live subscription (`ALREADY_SUBSCRIBED`), so it's never billed twice.
- **Account deletion.** Someone can't delete their account while a workspace that goes with it, or that only they are in, has a subscription that still renews (`ACCOUNT_PLAN_RENEWS`). They cancel in the customer portal first, so the API needs no write access to subscriptions. Uninstalling the App keeps the workspace and its subscription, and owners and admins can still open the Plan page to cancel. Deleting a workspace is refused the same way (`WORKSPACE_PLAN_RENEWS`), and so is deleting either while credits are left (`WORKSPACE_HAS_CREDITS`, `ACCOUNT_HAS_CREDITS`): people email us, and an operator refunds them by hand.
- **Webhooks.** `checkout.session.completed` and `customer.subscription.created`, `updated` and `deleted` re-read the subscription from Stripe (events arrive out of order) and write `workspace_plan` with reason `stripe`. Active, trialing and past-due subscriptions keep the plan until the period ends plus 3 days, so a missed renewal event lets the plan lapse instead of lasting forever. Any other status removes the `stripe` row, and an operator's own plan row is never touched. `workspace_billing.cancels_at` keeps when a canceled subscription stops, so the Plan page shows an end date for a plan that ends and none for one that renews. The workspace comes from the subscription's `workspace_id` metadata, then from its customer. The ops Slack hears once when a workspace subscribes, cancels (with the end date), changes its mind, or loses its subscription without canceling, such as after failed payments (`plan_changed` in `apps/api/src/operator/operator-pings.ts`).

The terms' "Paid plans and payments" section says a canceled plan lasts until the end of the paid month, so set the customer portal to cancel at the end of the billing period.

## Balance top-ups

Partner compute runs jobs on partner providers' runners and takes their cost from a prepaid balance. Behind the `provider-api` feature flag, owners and admins see Billing › Balance, which shows the balance, the top-ups so far and **Add funds**.

- **Checkout.** `POST /api/balance/top-up` takes a whole-dollar amount from $1 to $500 and answers a Checkout Session URL in `payment` mode, cards only, on the workspace's Stripe customer (created on first use, as for plans). The session and its PaymentIntent carry `purpose: balance_top_up`, the `workspace_id` and the `user_id` of whoever started it. Stripe Tax is off, as it is for plan checkout. The session turns Managed Payments off (`managed_payments[enabled]=false`): the account has it on by default, it doesn't cover a prepaid balance spent on partners' compute, and it refuses a card-only session.
- **Crediting.** `checkout.session.completed` and `checkout.session.async_payment_succeeded` re-read the session from Stripe with its PaymentIntent (`apps/api/src/balance.ts`). A credit is written only when the session is paid, the PaymentIntent succeeded, both name the workspace's own customer and workspace, both are in USD, and the amount received matches the session total and the $1 to $500 range. A payment that fails these checks is logged as `balance.top_up_mismatch` and never credited. Coming back from Checkout grants nothing on its own. Each new credit, from a top-up or an auto top-up, posts to the ops Slack with the amount, the workspace and who paid (`balance_funded` in `apps/api/src/operator/operator-pings.ts`), our own workspaces included.
- **One credit per payment.** Each credit is a row in `balance_credit` whose `idempotency_key` is the PaymentIntent id, and the insert does nothing when that key is already there. A redelivered webhook, a second event for the same payment, or the return page racing the webhook all leave one row.
- **Return page.** Checkout returns to `/billing?session_id=…` (Billing › Balance). The page calls `POST /api/balance/confirm`, which runs the same checks and the same insert, so the balance updates even when the webhook is late. It answers `BALANCE_PAYMENT_UNCONFIRMED` until Stripe confirms the payment, and the page asks again every few seconds.
- **Charges.** Each partner runner that took its job gets one row in `receipt`, keyed by its `request_id`. The `ProviderRunner` Durable Object writes it once the provider reports the runner's usage as final: the provider's machine usage at the lease's listed price (`lease_price` → `provider_listed_price`, picked from the provider's price file when RelayRunner asked), sold through `sellMicros()`, exact and rounded half-up once (`apps/api/src/receipts.ts`). A runner cancelled before it took its job (`not_online`, `not_needed`, `job_cancelled`, `job_taken`) gets no receipt. A job the user cancels while it runs is still charged. GitHub's job id and times are copied onto the receipt as evidence and never set the amount. A failed insert is retried until it lands, and the key keeps a retry from charging twice. Usage that stays unfinished for a week charges nothing and is logged as `provider_api.unbilled` for an operator.
- **Purchases.** Every partner runner the provider accepted, whether or not it took its job, gets one row in `purchase`, keyed by the same `request_id`: what RelayRunner owes the provider, at the same listed price (`apps/api/src/purchases.ts`). It's written with the receipt, from the same final usage, and `took_job` says whether the lease also has a receipt. A zero is written as a zero. `sellMicros()` returns the cost for now, so there's no margin yet. Purchases never touch the workspace's balance.
- **Holds.** Before RelayRunner asks a provider for a runner, the ProviderRunner places a hold in `balance_hold`, keyed by the request: 60 minutes at the provider's priciest per-runner sell price, since the rate is only known once the provider accepts (`apps/api/src/holds.ts`). One SQL statement inserts it only when credits minus receipts minus active holds cover it, so two picks can't spend the same money. A hold that doesn't fit skips the Router step with `provider_refused` / `balance_low` and the pick falls through to the next step; a late job on the label goes to a takeover. The receipt settles the hold and never charges more than it, or more than the price of the rate the provider quoted when it accepted; a lease that ends without a charge releases it. The hourly cron releases any hold still active after 24 hours.
- **Queue-time provisioning.** The pick never asks the provider. The label's ProviderRunner places the hold under `route:<label>`, keeps the label, and the pick answers it. When GitHub queues the job on the label, the ProviderRunner mints the one-job runner, moves the route's hold to the new request, and calls `POST /runners`: that call is the purchase commitment. A provider that refuses then releases the hold and hands the job to a takeover, like a late job. A route whose job never queues (skipped by an `if:`, a failed `needs`, a cancelled run) releases its hold when the run finishes: the `workflow_run` completed webhook asks each of the workspace's routes still holding money (`ProviderRunner.runCompleted`), and the one routed for that run and attempt lets go. A skipped job's `completed` (conclusion `skipped`, with no `queued`) releases it straight away. The 24-hour sweep stays as the backstop for a lost webhook.
- **Balance.** `GET /api/balance` answers the workspace's credits minus its receipts plus its adjustments (`balanceMicros`), its active holds (`heldMicros`) and what's left for new runners (`spendableMicros`), computed when read. `GET /api/balance/ledger` lists the top-ups, charges and adjustments together, newest first, with the balance after each, a page at a time by a cursor of time, kind and id (`apps/api/src/ledger.ts`). Receipts from before holds may have taken a balance below zero.
- **Grants.** An operator can add credit that isn't a payment, such as funding a test workspace or making good on a bad run, with the `grant_credit` action on the operator MCP server or **Grant credit** on the workspace's Admin page; both preview first and land in the ops audit log with their reason. A grant is a `balance_credit` row with `source: grant`, the operator as `created_by`, and the confirm token's hash as its idempotency key, so confirming one preview twice grants once; one grant is at most $500 (`apps/api/src/operator/grant-credit.ts`). It counts toward the balance and holds like any credit, but not toward auto top-up's monthly cap. Every grant posts to the ops Slack with the operator, amount, workspace and reason. The workspace's Balance page shows grants, and staging's balance credits, as credit from RelayRunner without the operator's name.
- **Refunds and disputes.** Refund a payment in Stripe; there's no refund button in the app. `charge.refunded`, `charge.dispute.created`, `charge.dispute.funds_withdrawn` and `charge.dispute.closed` tell a top-up's payment from a plan's by the charge's PaymentIntent: a top-up's credit is keyed by it, and any other charge is a plan payment (`apps/api/src/reversals.ts`). For a top-up, each refund (full or partial, listed from Stripe, keyed by the Refund's id) and each dispute Stripe took money for (keyed `dispute:<id>`) writes a negative `balance_adjustment`, and a won dispute writes it back (`dispute_won:<id>`). The whole amount comes off, even money already spent, so the balance can go below zero and paid jobs skip the workspace until it tops up again. It also turns auto top-up off with `failure: reversed`, so the card isn't charged again on its own. An inquiry (a `warning_` status) takes no money and changes nothing; if it escalates, `charge.dispute.funds_withdrawn` takes the money off. A dispute that closes before any of that reaches the balance is written then: a lost one comes off, and a won one comes off and goes back. A plan payment's refund or dispute leaves the balance alone; the plan follows the subscription. Every refund and dispute, either kind, posts to the ops Slack (`payment_reversed`); Stripe emails the account about disputes itself.
- **Deleted workspaces.** `balance_credit`, `balance_adjustment`, `receipt` and `purchase` have no foreign key to the workspace, so credits and charges stay when the workspace is deleted. Each row keeps the GitHub account id, and each credit its Stripe customer id, so an operator can find them again to refund or move them. A runner still waiting on its final usage when its workspace goes is charged anyway, since the provider bills for it.

## Auto top-up

Billing › Balance also lets owners and admins save a card and refill the balance automatically (`apps/api/src/auto-top-up.ts`, `packages/billing/src/auto-top-up.ts`). The `auto_top_up` table keeps one row per workspace: on or off, the threshold, the amount, the saved card's PaymentMethod id and its brand, last four digits and expiry.

- **Saving a card.** `POST /api/balance/card` answers a Checkout Session URL in `setup` mode, cards only, on the workspace's customer, with `purpose: auto_top_up_card`. Checkout returns to `/billing?setup_session_id=…`, and the page calls `POST /api/balance/card/confirm`; `checkout.session.completed` does the same from the webhook. Either re-reads the session with its SetupIntent and keeps the card only when the SetupIntent succeeded for off-session use on the workspace's own customer. Saving a card turns auto top-up on and detaches the card it replaced. `DELETE /api/balance/card` detaches the card and turns auto top-up off.
- **Settings.** `PUT /api/balance/auto-top-up` takes `enabled`, `thresholdUsd` (whole dollars, $0 to $1,000) and `amountUsd` (the manual top-up range, $1 to $500). Turning it on needs a saved card and clears the last failure. `GET /api/balance` answers them under `autoTopUp`.
- **When it runs.** A refill is due when the spendable balance (credits minus receipts minus active holds) is below the threshold. A hold is the only thing that lowers it, so the `ProviderRunner` asks for a check in the background each time it places a hold or finds one doesn't fit. The hourly cron checks every workspace with auto top-up on as a backstop. The job whose hold didn't fit still skips the step; the jobs after the refill see the new money.
- **Charging.** The refill creates an off-session PaymentIntent on the saved card with `confirm: true`, `purpose: auto_top_up` and an idempotency key per attempt. A conditional update takes the workspace's lock (`charging_attempt_id`, `charging_started_at`, and `charging_until` ten minutes out), so jobs ending together start one charge; the attempt id goes in the PaymentIntent's metadata. The lock is freed only by the attempt that holds it, once its charge has a known outcome. A charge that succeeds is credited at once from the PaymentIntent as Stripe answers it, with `source: auto_top_up` and the PaymentIntent id as the idempotency key. `payment_intent.succeeded` credits the same payment from the webhook, for a charge whose answer the Worker never saw, and frees the lock only for that payment's own attempt. If the lock passes with the attempt still set (the Worker died, or Stripe's answer was lost and no webhook came), the next check lists the customer's PaymentIntents since the attempt began and settles that attempt's one before anything is charged again; only an attempt that never created a PaymentIntent is dropped.
- **Limits.** Auto top-up charges at most $1,000 a UTC month (`AUTO_TOP_UP_MONTHLY_MAX_CENTS`). Past that it stops until the next month and logs `auto_top_up.month_max`.
- **Failures.** A declined card, or a bank that asks the cardholder to authenticate (`authentication_required`), turns auto top-up off, keeps the reason on the row, shows it on the Balance page, and emails the workspace's owners and admins (`auto-top-up-failed`). An error that says nothing about the card (a network error, Stripe being down) leaves auto top-up on and keeps the lock until it passes, so the webhook can credit a charge that went through.

Auto top-up adds `payment_intent.succeeded` to the webhook events and **Write** on PaymentMethods to the restricted key; both are in the setup steps below.

## Where each mode runs

| Environment | Stripe              | Secrets Store names                                          | Webhook endpoint                                               |
| ----------- | ------------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| Production  | Live only           | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                 | `https://api.relayrunner.dev/api/stripe/webhook` (live)        |
| Staging     | RelayRunner sandbox | `STAGING_STRIPE_SECRET_KEY`, `STAGING_STRIPE_WEBHOOK_SECRET` | `https://staging.relayrunner.dev/api/stripe/webhook` (sandbox) |
| Local       | RelayRunner sandbox | the local Secrets Store (below)                              | `stripe listen`                                                |

Production never takes sandbox keys. Stripe keeps customers, cards and payments apart per mode, so a `cus_…` saved under one mode doesn't exist under the other. To test production, pay a small real top-up on an operator's own card; refunding it takes it back off the balance.

Staging's webhook path is in the **relayrunner staging bypass** Access app, since Stripe can't pass Access; the endpoint checks its own signature.

## Set up a Stripe sandbox

These steps set up staging. For production, follow them in the live account with live keys under the production names.

1. In the Stripe dashboard, open the RelayRunner sandbox.
2. Create a restricted key (Developers › API keys › Create restricted key). Give it **Write** on Customers, Checkout Sessions, SetupIntents, PaymentIntents, PaymentMethods and Customer portal, and **Read** on Prices, Subscriptions, Charges and Disputes. Auto top-up needs SetupIntents and PaymentIntents (save the card, charge it off-session) and PaymentMethods write (detach a replaced or removed card).
3. Add a webhook endpoint (Developers › Webhooks › Add destination):
   - URL: `https://staging.relayrunner.dev/api/stripe/webhook` (production's live endpoint: `https://api.relayrunner.dev/api/stripe/webhook`)
   - API version: the one `GET /api/admin/stripe` shows as `apiVersion`.
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.succeeded`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.closed`.
4. Save both secrets in the account's Secrets Store (`eac3493b9fef4234a832f5f3fdcc8a41`), where the GitHub App keys are. `apps/api/wrangler.jsonc` binds `STAGING_STRIPE_SECRET_KEY` and `STAGING_STRIPE_WEBHOOK_SECRET` to `relayrunner-api-staging`, and `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (live) to `relayrunner-api`:

   ```sh
   set -a; source .env; set +a
   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
     --body "$(jq -n --arg v "rk_test_..." '[{name: "STAGING_STRIPE_SECRET_KEY", value: $v, scopes: ["workers"]}]')"
   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
     --body "$(jq -n --arg v "whsec_..." '[{name: "STAGING_STRIPE_WEBHOOK_SECRET", value: $v, scopes: ["workers"]}]')"
   ```

   Or add them in the Cloudflare dashboard under Secrets Store, with the Workers scope. Create them before this PR deploys: a Worker that binds a Secrets Store secret that doesn't exist may fail to deploy.

5. Create the Paid product with a monthly recurring price whose lookup key and `metadata.plan` are both `paid`, and save a customer portal configuration (Settings › Billing › Customer portal):

   ```sh
   stripe products create --name Paid
   stripe prices create --product prod_... --currency usd --unit-amount <cents> \
     -d "recurring[interval]=month" -d "metadata[plan]=paid" --lookup-key paid
   ```

6. Open `/api/admin/stripe` on staging. It should show `mode: "test"` and `keyWorks: true`. Send a test event from the endpoint's page in Stripe and reload: it shows up under `recentEvents`.

Production is the same steps in the live account, under the production names, and `/api/admin/stripe` on production shows `mode: "live"`. Both secrets are replaced together, since the signing secret belongs to one endpoint in one mode.

## Locally

`wrangler dev` reads a local Secrets Store. Seed it once with a sandbox key, then forward events with the Stripe CLI:

```sh
npx wrangler secrets-store secret create eac3493b9fef4234a832f5f3fdcc8a41 --name STRIPE_SECRET_KEY --scopes workers -c apps/api/wrangler.jsonc
stripe listen --forward-to http://localhost:8787/api/stripe/webhook
```

`stripe listen` prints a `whsec_...` signing secret: store it locally the same way as `STRIPE_WEBHOOK_SECRET`. `stripe trigger customer.created` sends an event through it. To try a checkout end to end, turn on the `billing` flag locally and use card `4242 4242 4242 4242`.

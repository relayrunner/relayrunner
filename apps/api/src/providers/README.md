# Providers in the API

Everything the API does for runner providers: their listings, prices, included minutes and the accounts workspaces connect. Data and pure functions that other apps need too live in [`@relayrunner/providers`](../../../../packages/providers).

- **`catalog/`**: the provider list with operator rows on top (`provider-catalog.ts`), saving a listing and the workspace that manages it (`provider-listing.ts`), and finding the provider in a job's labels (`cloud-providers.ts`).
- **`prices/`**: list prices with operator overrides (`prices.ts`), the daily price check that reads price pages and price files (`price-check.ts`), and what an account has spent on a provider this month (`provider-spend.ts`).
- **`minutes/`**: included minutes and what is left of them: GitHub Actions billing (`actions-billing.ts`), Blacksmith free minutes, Checklane and Jog free minutes counted from spend (`spend-minutes.ts`), and the run-out projection.
- **`connections/`**: the read-only tokens and OAuth accounts workspaces connect (`provider-connections.ts`, `provider-tokens.ts`, the Boat and Groundbox files), the hourly usage sync (`provider-sync.ts`), and one billing adapter per provider in `billing/`.
- **`compute/`**: starting runners on a provider through its adapter (`providers/catalog/<id>/adapter.ts`): the adapter list and connection (`adapters.ts`), and for Provider API providers their config, lease ids, lease pricing from the price file (`provider-api.ts`) and the request rows (`provider-api-store.ts`). The Router leases during the pick (`routing/api-provider-pick.ts`) and the `ProviderRunner` watches the lease.
- **`routes/`**: `/api/providers` (pages and reports), `/api/admin/providers` (operators) and `/api/provider-account` (the provider's own workspace).

Routing decisions that use this data, such as provider health and takeover, stay in [`routing/`](../routing), and the per-provider reports stay in [`reports/`](../reports).

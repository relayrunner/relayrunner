# Contributing to the catalog

The catalog is what RelayRunner knows about each runner service: its name, its labels, its runner sizes and its list prices. Most changes are small and need no tests of their own.

## Fix a price

1. In [`src/prices.ts`](src/prices.ts), add a row to `BASE_PRICES` under the provider's other rows, with the new price and `from` set to the day it changed. Don't edit the old row: jobs are priced at the rate on the day they ran, so the old row keeps pricing older jobs. Link the page that shows the new price in the comment above the rows.
2. If the service publishes a [price file](https://relayrunner.dev/docs/providers/publish-prices), you don't need a pull request: the daily price check reads it and an operator approves the change.

## Add a provider

For a service listed on the customer's own account (labels and a GitHub App):

1. **Facts** in [`src/index.ts`](src/index.ts): an id in `PROVIDER_IDS` and an entry in `PROVIDERS` with its name, a one-line summary, how its labels look, an example `runs-on`, and links to its docs and dashboard. Add `hidden: true` so it starts hidden.
2. **Prices** in [`src/prices.ts`](src/prices.ts): its rates in `RATES`, list prices in `BASE_PRICES`, and the labels `labelRate` maps to them.
3. **Labels** under `labelPrefixes` in [`src/relay.json`](src/relay.json), its id in `HOSTED_PROVIDER_IDS`, and its GitHub App's slug in `APP_SLUG_PATTERNS`. If it refuses public repos or personal accounts, add it to `SKIPS_PUBLIC_REPOS` or `SKIPS_PERSONAL_ACCOUNTS` and give it `auto` sizes in [`src/auto-sizes.ts`](src/auto-sizes.ts).
4. **Runners** in [`src/runner-catalog.ts`](src/runner-catalog.ts), so the provider page and the runners table list its sizes.
5. **Tests**: a case in [`src/index.test.ts`](src/index.test.ts) for its labels, and one in [`src/prices.test.ts`](src/prices.test.ts) for each new label shape. Leave prices out of tests.
6. **Outside this folder**: its logo SVG in `apps/site/public/providers/`, its icon and color in `apps/web/src/components/providers.tsx` and `apps/web/src/styles.css`, and a relay input of the same name in [relayrunner/actions](https://github.com/relayrunner/actions).

[Get listed](https://relayrunner.dev/docs/providers/get-listed) has the same steps with more detail, and an email route if you'd rather not open a pull request.

For a service on the Provider API, start with [`../api`](../api) instead.

## Check your change

```sh
pnpm vitest run providers/catalog
pnpm check
```

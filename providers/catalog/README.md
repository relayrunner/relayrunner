# Provider catalog

Everything RelayRunner knows about a runner cloud, one folder per provider. To see what's defined for Blacksmith, open [`blacksmith/`](blacksmith). To add a provider, add a folder.

> **Pilot.** Blacksmith and Groundbox live here so far. The other providers are still in [`packages/providers`](../../packages/providers), and move here one by one.

## A provider's folder

| File            | What it holds                                                                                                                                   | Kind     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `provider.json` | Name, summary, links, setup, how its labels start, its GitHub App's slug, which repos it skips, and a billing connection if it has one.         | Manifest |
| `runners.json`  | Every runner it sells (the Machine prices grid), the label RelayRunner answers for each size when a job asks for a shape, and its 2 vCPU quote. | Manifest |
| `prices.json`   | Its rates, and list prices for each, dated from the day they took effect. A price change is a new row with a new `from`. Old rows stay.         | Manifest |
| `plans.json`    | The plans it sells for GitHub Actions: fee, what's included, limits, free minutes, trial. Optional.                                             | Manifest |
| `labels.ts`     | How a runs-on label turns into a rate and size. Code, because labels have images and bare names a list can't hold.                              | Code     |
| `price-page.ts` | How the daily price check reads its pricing page, for a provider that doesn't publish a price file. Optional.                                   | Code     |

Each manifest names its JSON Schema in `$schema`, so your editor checks it as you type. The schemas are written from [`schema/schema.ts`](schema/schema.ts).

## Adding a provider

1. Copy a folder that looks like yours: [`groundbox/`](groundbox) prices each runner on its own, [`blacksmith/`](blacksmith) prices per vCPU.
2. Fill in the manifests from the provider's pricing and docs pages. Put a `source` on each price.
3. Write `labels.ts` so every label in `runners.json` turns into one of the rates in `prices.json`.
4. List the folder in [`index.ts`](index.ts), and add its id to `PROVIDER_IDS` and `HOSTED_PROVIDER_IDS` in [`packages/providers`](../../packages/providers/src).
5. Add its label prefixes to [`relay.json`](../../packages/providers/src/relay.json), which the CLI reads, and its input to the relay in [relayrunner/actions](https://github.com/relayrunner/actions).
6. Run `pnpm check`. [`catalog.test.ts`](catalog.test.ts) checks every manifest against its schema, that every listed runner has a price, and that the folder is listed.

Steps 4 and 5 go away once every provider has moved here.

## Fixing a price

Add a row to the provider's `prices.json` with the new price and the day it takes effect in `from`. Don't edit the old row: jobs that ran before that day are still priced at it. A provider that publishes its own [price file](https://relayrunner.dev/docs/providers/publish-prices) doesn't need this. RelayRunner reads theirs each day, and these rows are only the fallback.

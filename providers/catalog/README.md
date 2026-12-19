# Provider catalog

Everything RelayRunner knows about a runner cloud, one folder per provider. To see what's defined for Blacksmith, open [`blacksmith/`](blacksmith). To add a provider, add a folder.

Every runner cloud lives here. GitHub's own runners, RelayRunner's Cloudflare Container, Modal and the mock provider stay in code in [`packages/providers`](../../packages/providers), since they aren't runner clouds a contributor adds.

## A provider's folder

| File            | What it holds                                                                                                                                   | Kind     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `provider.json` | Name, summary, links, setup, how its labels start, its GitHub App's slug, which repos it skips, and a billing connection if it has one.         | Manifest |
| `runners.json`  | Every runner it sells (the Machine prices grid), the label RelayRunner answers for each size when a job asks for a shape, and its 2 vCPU quote. | Manifest |
| `prices.json`   | Its rates, and list prices for each (`usd` a minute or `usdPerHour`), dated from the day they took effect. A change is a new row. Optional.     | Manifest |
| `plans.json`    | The plans it sells for GitHub Actions: fee, what's included, limits, free minutes, trial. Optional.                                             | Manifest |
| `labels.ts`     | How a runs-on label turns into a rate and size. Code, because labels have images and bare names a list can't hold.                              | Code     |
| `price-page.ts` | How the daily price check reads its pricing page, for a provider that doesn't publish a price file. Optional.                                   | Code     |

Each manifest names its JSON Schema in `$schema`, so your editor checks it as you type. The schemas are written from [`schema/schema.ts`](schema/schema.ts).

## Adding a provider

1. Copy a folder that looks like yours: [`blacksmith/`](blacksmith) prices per vCPU, [`groundbox/`](groundbox) prices each runner on its own, [`latchkey/`](latchkey) names runners by size (`latchkey-small`) and lists their `sizes` in `runners.json`, [`namespace/`](namespace) prices a shape the label spells out, and [`runs-on/`](runs-on) has no list prices at all.
2. Fill in the manifests from the provider's pricing and docs pages. Put a `source` on each price.
3. Write `labels.ts` so every label in `runners.json` turns into one of the rates in `prices.json`.
4. Run `pnpm --filter @relayrunner/provider-catalog generate`. It adds the folder to the end of [`order.json`](order.json) (the order lists show providers in; move it if it belongs elsewhere), writes [`index.ts`](index.ts), and copies its label prefixes into the [`relay.json`](../../packages/providers/src/relay.json) the CLI reads.
5. Add its input to the relay in [relayrunner/actions](https://github.com/relayrunner/actions).
6. Run `pnpm check`. [`catalog.test.ts`](catalog.test.ts) checks every manifest against its schema, that every listed runner has a price, and that what `generate` writes is up to date.

The apps pick the provider up from there: `PROVIDER_IDS`, `HOSTED_PROVIDER_IDS`, the billing list and the agents' tool descriptions are all built from this folder.

## Fixing a price

Add a row to the provider's `prices.json` with the new price and the day it takes effect in `from`. Don't edit the old row: jobs that ran before that day are still priced at it. A provider that publishes its own [price file](https://relayrunner.dev/docs/providers/publish-prices) doesn't need this. RelayRunner reads theirs each day, and these rows are only the fallback.

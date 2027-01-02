# Provider catalog

Everything RelayRunner knows about a provider, one folder per provider. To see what's defined for Blacksmith, open [`blacksmith/`](blacksmith). To add a provider, add a folder.

A folder is a runner cloud (jobs reach it by its `runs-on` labels, `routing` in `provider.json`), a provider RelayRunner starts compute on through an `adapter.ts`, or both. `ls */adapter.ts` lists every provider RelayRunner can start compute on. [`github/`](github) keeps only GitHub's prices (`prices.json`): GitHub's own runners, RelayRunner's Cloudflare Container and Modal otherwise stay in code in [`packages/providers`](../../packages/providers) for now.

## A provider's folder

| File            | What it holds                                                                                                                                                                                                                                                                          | Kind     |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `provider.json` | Name, summary, links, setup, how its labels start, its GitHub App's slug, which repos it skips, whether it bills by the second (`billedBySecond`), and a billing connection if it has one.                                                                                             | Manifest |
| `runners.json`  | Every runner it sells (the Machine prices grid), the label RelayRunner answers for each size when a job asks for a shape, and its 2 vCPU quote.                                                                                                                                        | Manifest |
| `prices.json`   | Our own copy of its price file, in the version 2 format providers publish: each price's machine `shape` (or `item: cpu` for a price per vCPU), `price_usd` a minute, the `labels` it prices and the day it took effect, plus the book `rate` it is. A change is a new price. Optional. | Manifest |
| `plans.json`    | The plans it sells for GitHub Actions: fee, what's included, limits, free minutes, trial, each limit and free amount with the quote it was read from. Optional.                                                                                                                        | Manifest |
| `labels.ts`     | How a runs-on label turns into a rate and size. Code, because labels have images and bare names a list can't hold.                                                                                                                                                                     | Code     |
| `price-page.ts` | How the daily price check reads its pricing page, for a provider that doesn't publish a price file. Optional.                                                                                                                                                                          | Code     |
| `adapter.ts`    | How RelayRunner starts, watches, cancels and reads usage for a runner (the [adapter interface](../adapter)). Only for compute providers.                                                                                                                                               | Code     |

`runners.json` and `labels.ts` are for runner clouds, and a folder without `routing` has neither. Every price RelayRunner charges by is in some folder's `prices.json`: there is no other list of prices in code.

## Adapters

`adapter.ts` default-exports a `ProviderAdapter`. A provider that implements the [Provider API](../api) writes two lines, like [`mock/adapter.ts`](mock/adapter.ts): `export default providerApiAdapter()`. A provider with its own API implements the four calls against it. `generate` lists every `adapter.ts` in [`adapters.ts`](adapters.ts), which only the API imports, so adapter code never reaches the dashboard or site.

To try an adapter against the provider's real API before the Router sends it jobs, run one lease through it with [`try-adapter.ts`](try-adapter.ts): `PROVIDER_KEY=... pnpm --filter @relayrunner/provider-catalog try <id> --repo <owner/name>`. It mints a one-job runner on a repository you admin, starts it, follows its status, reads its usage and cancels it.

Boat starts sandboxes in a `relayrunner-ci` environment on the Boat account, which passes only the sandbox's own key so a sandbox can stop itself when its runner exits. Create it once per Boat account with a temporary key that has the environment actions: `BOAT_KEY=... pnpm --filter @relayrunner/provider-catalog boat-environment`. Without it, Boat sandboxes still run but keep billing until the job's completed webhook arrives.

Ubicloud VMs start from our own image, `relayrunner-ubuntu-2404`: Ubuntu 24.04 with GitHub's runner, Docker and the tools in [`ubicloud/image/install.sh`](ubicloud/image/install.sh). The [Ubicloud image](../../.github/workflows/ubicloud-image.yml) workflow rebuilds it every week, and by hand after a change (Actions › Ubicloud image › Run workflow). It needs the `UBICLOUD_KEY` repo secret, the project ID and a token as `pj…:pat-…`. In a project without the image, VMs start from plain Ubuntu, with only the runner and Docker added.

Code in this folder imports only other `providers/*` packages and npm packages, never `apps/` or `packages/` (a lint rule checks). The API runs adapters and `labels.ts`, so they're reviewed like API code.

Each manifest names its JSON Schema in `$schema`, so your editor checks it as you type. The schemas are written from [`schema/schema.ts`](schema/schema.ts).

## Adding a provider

1. Copy a folder that looks like yours: [`blacksmith/`](blacksmith) prices per vCPU, [`groundbox/`](groundbox) prices each runner on its own, [`latchkey/`](latchkey) names runners by size (`latchkey-small`) and lists their `sizes` in `runners.json`, [`namespace/`](namespace) prices a shape the label spells out, and [`runs-on/`](runs-on) has no list prices at all.
2. Fill in the manifests from the provider's pricing and docs pages. Put a `source` on each price.
3. Write `labels.ts` so every label in `runners.json` turns into one of the rates in `prices.json`.
4. Run `pnpm --filter @relayrunner/provider-catalog generate`. It adds the folder to the end of [`order.json`](order.json) (the order lists show providers in; move it if it belongs elsewhere), writes [`index.ts`](index.ts), and copies its label prefixes into the [`relay.json`](../../packages/providers/src/relay.json) the CLI reads.
5. Add its input to the relay in [relayrunner/actions](https://github.com/relayrunner/actions).
6. Run `pnpm check`. [`catalog.test.ts`](catalog.test.ts) checks every manifest against its schema, that every listed runner has a price, and that what `generate` writes is up to date.

The apps pick the provider up from there: `PROVIDER_IDS`, `HOSTED_PROVIDER_IDS`, the billing list and the agents' tool descriptions are all built from this folder.

## Plan limits and free amounts

Each plan in `plans.json` lists its limits in `caps` and what it includes in `allowances`:

```json
"caps": [
  {
    "of": "jobs",
    "max": 20,
    "past": "wait",
    "higher": [{ "max": 60, "when": "when there's room" }],
    "quotes": [
      { "page": "https://example.com/docs/limits", "text": "Starter runs 20 jobs at once, up to 60 when there's room; more wait." }
    ]
  }
],
"allowances": [
  {
    "minutes": 3000,
    "unit": "vcpu",
    "every": "month",
    "card": false,
    "past": "wait",
    "quotes": [
      { "page": "https://example.com/pricing", "text": "3,000 free minutes a month, no card needed." }
    ]
  }
]
```

- Read each fact on the provider's own pages, and quote the sentence that says it. Quotes stay short and are copied exactly; everything else is in our own words. A test fails when a number isn't in one of its quotes.
- `max` is what a new account on the plan gets. An account can reach more in `higher`.
- Leave `past` out when the provider doesn't say what happens. Don't guess it.
- Give credit that comes once `every: "once"`, so the Overview doesn't count it every month.
- These are the public terms for a customer's own account. What RelayRunner's own account may use is `limits` in the provider's `adapter.ts`.

The plan cards on the site write their limits from `caps`. Put a limit `caps` has no field for, such as repos or seats, in `limits`.

## Fixing a price

Add a price to the provider's `prices.json`, a copy of the old one with the new `price_usd` and the day it takes effect in `from`. Don't edit the old price: jobs that ran before that day are still priced at it. Prices are per minute: a provider that quotes by the hour or per runner gets the per-minute price to 12 places, and a `note` with what it lists. A provider that publishes its own [price file](https://relayrunner.dev/docs/providers/publish-prices) doesn't need this. RelayRunner reads theirs each day, and these prices are only the fallback. A change to a provider's page or version 1 file only raises an alert in the daily price check: this file is where the price changes.

`prices.json` is our own copy of the provider's price file. A Provider API lease (a provider with an `adapter.ts`) is priced from it by machine shape. It stands in whenever the provider has no version 2 file of its own in force: no file, a version 1 file, or one that can't be read. When the provider's own version 2 file is in force, that file wins outright, and our copy doesn't fill in a machine it leaves out.

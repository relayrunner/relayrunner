# Providers

What a runner service needs to build against RelayRunner lives in this folder: the catalog of providers and their adapters, the adapter interface, the Provider API contract, example price files, and the check that tests a Provider API implementation. The site publishes the contract from here, so the docs and the files can't drift apart.

There are two ways to take jobs from RelayRunner. The [overview](https://relayrunner.dev/docs/providers/overview) compares them side by side.

## On the customer's own account

Your customers sign up with you, and jobs reach your GitHub App through your `runs-on` labels. You bill the customer as you do today.

1. **Get listed.** Email the details or open a pull request that adds your folder to [`catalog/`](catalog), as [Get listed](https://relayrunner.dev/docs/providers/get-listed) describes.
2. **Keep prices current.** Publish a version 1 [price file](https://relayrunner.dev/docs/providers/publish-prices) at `/.well-known/runner-prices.json`, starting from [`api/examples/runner-prices.v1.json`](api/examples/runner-prices.v1.json).

## On demand, through an adapter

The customer has no account with you. RelayRunner calls your existing API for a machine per job, through a small adapter, and you invoice RelayRunner.

Write an `adapter.ts` in your [`catalog/`](catalog) folder that turns each lease into calls to your API, as [`groundbox/`](catalog/groundbox/adapter.ts) does. The [adapter guide](https://relayrunner.dev/docs/providers/adapters) walks through it, and [`adapter/`](adapter) has the interface.

## On demand, through the Provider API

If you have no public API that starts machines, build these endpoints to RelayRunner's spec instead of writing an adapter.

1. **Read the contract.** [`api/`](api) has the OpenAPI spec, the price file's JSON Schema and example price files. The [Provider API guide](https://relayrunner.dev/docs/providers/provider-api) walks through it.
2. **Build against the mock.** [relayrunner/mock-provider](https://github.com/relayrunner/mock-provider) is a working Provider API on Cloudflare Containers that you can read or fork.
3. **Check it.** Run [`provider-check`](provider-check) against your base URL: `npx @relayrunner/provider-check --base https://api.example.dev`.
4. **Publish a version 2 price file** with your rates, shapes and `api` block, starting from [`api/examples/runner-prices.v2.json`](api/examples/runner-prices.v2.json).

## What's here

| Folder                              | What it is                                                               | Package                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| [`catalog/`](catalog)               | One folder per provider: its listing, runners, prices, plans, adapter.   | `@relayrunner/provider-catalog` (workspace only)                                                  |
| [`api/`](api)                       | The Provider API v1 contract: OpenAPI spec, price file schema, examples. | `@relayrunner/provider-api` (workspace only), published at `relayrunner.dev/schemas/`             |
| [`adapter/`](adapter)               | The adapter interface, and the shared adapter for the Provider API.      | `@relayrunner/provider-adapter` (workspace only)                                                  |
| [`provider-check/`](provider-check) | The conformance check for a Provider API implementation.                 | [`@relayrunner/provider-check`](https://www.npmjs.com/package/@relayrunner/provider-check) on npm |

The code that reads the catalog (label matching, the price book, auto sizes, the runner table) is in [`packages/providers`](../packages/providers), along with the providers that haven't moved to `catalog/` yet. The API's own provider code, which reads D1 and calls provider APIs, is in [`apps/api/src/providers`](../apps/api/src/providers) and [`apps/api/src/sandboxes`](../apps/api/src/sandboxes).

## Contributing

Run `pnpm check` from the repo root before you open a pull request. Tests check that the spec, schema and examples agree with what RelayRunner sends and parses.

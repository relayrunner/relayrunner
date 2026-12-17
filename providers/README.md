# Providers

Everything a runner service needs to work with RelayRunner lives in this folder: the listing and prices the app reads, the Provider API contract, and the check that tests an implementation against it. The dashboard, API, site and CLI all read from here, so a change in this folder is live everywhere once it merges.

There are two ways to take jobs from RelayRunner. The [overview](https://relayrunner.dev/docs/providers/overview) compares them side by side.

## On the customer's own account

Your customers sign up with you, and jobs reach your GitHub App through your `runs-on` labels. You bill the customer as you do today.

1. **Get listed.** Add your service to [`catalog/`](catalog): its facts, labels and list prices. [`catalog/CONTRIBUTING.md`](catalog/CONTRIBUTING.md) lists each file to change, or you can email the details instead ([Get listed](https://relayrunner.dev/docs/providers/get-listed)).
2. **Keep prices current.** Publish a version 1 [price file](https://relayrunner.dev/docs/providers/publish-prices) at `/.well-known/runner-prices.json`, or fix the price in [`catalog/src/prices.ts`](catalog/src/prices.ts) with a pull request.

## On demand, through the Provider API

The customer has no account with you. RelayRunner calls your API for a machine per job, and you invoice RelayRunner.

1. **Read the contract.** [`api/`](api) has the OpenAPI spec, the price file's JSON Schema and example price files. The [Provider API guide](https://relayrunner.dev/docs/providers/provider-api) walks through it.
2. **Build against the mock.** [relayrunner/mock-provider](https://github.com/relayrunner/mock-provider) is a working Provider API on Cloudflare Containers that you can read or fork.
3. **Check it.** Run [`provider-check`](provider-check) against your base URL: `npx @relayrunner/provider-check --base https://api.example.dev`.
4. **Publish a version 2 price file** with your rates, shapes and `api` block.

## What's here

| Folder                              | What it is                                                                          | Package                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`catalog/`](catalog)               | Providers, labels, runner sizes, list prices and plans, as data and pure functions. | `@relayrunner/providers` (workspace only)                                                         |
| [`api/`](api)                       | The Provider API v1 contract: OpenAPI spec, price file schema, examples.            | `@relayrunner/provider-api` (workspace only), published at `relayrunner.dev/schemas/`             |
| [`provider-check/`](provider-check) | The conformance check for a Provider API implementation.                            | [`@relayrunner/provider-check`](https://www.npmjs.com/package/@relayrunner/provider-check) on npm |

The API's own provider code, which reads D1 and calls provider APIs, stays in [`apps/api/src/providers`](../apps/api/src/providers) and [`apps/api/src/sandboxes`](../apps/api/src/sandboxes).

## Contributing

Run `pnpm check` from the repo root before you open a pull request. Tests next to each file check how labels map to rates and sizes, and that the spec, schema and examples agree with what RelayRunner sends and parses.

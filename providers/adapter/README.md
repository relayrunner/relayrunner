# Provider adapter

The interface between RelayRunner's routing and a provider's compute. RelayRunner owns the GitHub side and the money. It picks the job, mints the one-job runner, prices and holds the lease, watches the job, and settles the purchase from the usage the adapter reports. An adapter only turns four calls into the provider's own API.

| Call     | Does                                                                | Answers                                                            |
| -------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `start`  | Asks for a runner for one lease, within 10 s (the pick waits on it) | Accepted, or a refusal with a [v1 error code](../api)              |
| `status` | Reads where a lease is                                              | `starting`, `running`, `ended`, `cancelled`, `failed` or `unknown` |
| `cancel` | Ends a lease, with a reason                                         | Confirmed, unknown lease, or not confirmed (RelayRunner retries)   |
| `usage`  | Reads what a lease used                                             | Usage lines (quantities only, RelayRunner prices them), or not yet |

The types are the Provider API v1 contract's, so the Router and the ledger can't tell an adapter from a provider that implements the API.

## Two ways in

- **Implement the Provider API.** The adapter for that spec is here, in [`provider-api.ts`](provider-api.ts). Your catalog folder's `adapter.ts` is just `export default providerApiAdapter()`, like [the mock's](../catalog/mock/adapter.ts).
- **Write an adapter.** If you already have an API for starting machines, implement `ProviderAdapter` against your own endpoints. Translate the lease into your request, and your answers and errors back into these types. An adapter gets an `AdapterContext` (`fetch` and a clock) and nothing else from RelayRunner: no database, no Worker bindings.

## Files

- [`index.ts`](index.ts): the interface and its types (`@relayrunner/provider-adapter`).
- [`provider-api.ts`](provider-api.ts): the shared adapter for providers that implement the Provider API (`@relayrunner/provider-adapter/provider-api`).

Each provider's adapter is its catalog folder's `adapter.ts` ([`providers/catalog/<id>/adapter.ts`](../catalog)).

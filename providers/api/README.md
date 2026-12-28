# Provider API

The contract between RelayRunner and a service that takes jobs on demand. Read the [Provider API guide](https://relayrunner.dev/docs/providers/provider-api) first. The files here are the machine-readable half of it.

| File                                                                     | Published at                                                                                                         |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [`provider-api-v1.openapi.json`](provider-api-v1.openapi.json)           | [relayrunner.dev/schemas/provider-api-v1.openapi.json](https://relayrunner.dev/schemas/provider-api-v1.openapi.json) |
| [`runner-prices.json`](runner-prices.json), the price file's JSON Schema | [relayrunner.dev/schemas/runner-prices.json](https://relayrunner.dev/schemas/runner-prices.json)                     |
| [`examples/runner-prices.v1.json`](examples/runner-prices.v1.json)       | A version 1 price file, for a service listed on the customer's own account.                                          |
| [`examples/runner-prices.v2.json`](examples/runner-prices.v2.json)       | A version 2 price file, for a service on the Provider API.                                                           |

The site serves the spec and schema from these files (`apps/site/src/pages/schemas/`), and the [API reference](https://relayrunner.dev/docs/providers/api) renders from the same spec, so they can't drift apart. `apps/api/src/sandboxes/provider-api-spec.test.ts` checks that RelayRunner's client sends what the spec says, that the spec's examples parse, and that the example price files pass the schema.

To try an implementation, run [`provider-check`](../provider-check). For a working one to read, see [relayrunner/mock-provider](https://github.com/relayrunner/mock-provider).

## Changing the contract

A change here is a change for every provider. Keep v1 additive: a new optional field, a new error code a provider may send. Anything a provider would have to change for is a new major version with its own spec file. Update the guide in `apps/site/src/content/docs/docs/providers/` and `provider-check` in the same pull request.

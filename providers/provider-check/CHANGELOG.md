# @relayrunner/provider-check

## 0.6.0

### Minor Changes

- 3412eac: Rename `--row <key>` to `--price <key>`, and say "price" instead of "row" in check names and messages, to match the price file docs.

## 0.5.1

### Patch Changes

- 25ded26: Call the bound on usage quantities the usage ceiling, as the Provider API reference does.

## 0.5.0

### Minor Changes

- 1261cb7: Price file rows drop `rate` and may carry `labels` and `tier`. A row is named by its shape and tier (such as `linux-x64-4cpu-16gib`), so `--rate` is now `--row <key>`. A tiered row is never picked for a lease, matching how RelayRunner prices leases at standard rows only.

### Patch Changes

- b68ec78: Link each failed rule to its section of the Provider API reference instead of the guide.

## 0.4.0

### Minor Changes

- cc31a57: `--base` is used as given: the check no longer adds `/v1`. Pass your full base URL, such as `https://api.example.dev/v1`.
- 2b8b2ac: Price file rows price a machine a minute (`machine_minute`) or a second (`machine_second`); hour units are gone. `minimum_seconds` and `increment_seconds` are optional and default to 0 and 1, per second with no minimum.

## 0.3.0

### Minor Changes

- fa927c2: Stop checking `rates`: the 202, a runner's status and usage lines no longer carry a rate. Usage lines are `item` + `quantity` + `unit`, and the bound check prices the lease at your cheapest machine row that fits the shape, as RelayRunner does.

## 0.2.0

### Minor Changes

- 711c117: Check Provider API v1 without `accept`: starts send only the shape, and a 202's rate must be the cheapest routed price row that fits it. VA4 now sends a shape bigger than any row and expects `422 unsupported`.

# @relayrunner/provider-check

## 0.3.0

### Minor Changes

- fa927c2: Stop checking `rates`: the 202, a runner's status and usage lines no longer carry a rate. Usage lines are `item` + `quantity` + `unit`, and the bound check prices the lease at your cheapest machine row that fits the shape, as RelayRunner does.

## 0.2.0

### Minor Changes

- 711c117: Check Provider API v1 without `accept`: starts send only the shape, and a 202's rate must be the cheapest routed price row that fits it. VA4 now sends a shape bigger than any row and expects `422 unsupported`.

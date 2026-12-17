---
"@relayrunner/provider-check": minor
---

Stop checking `rates`: the 202, a runner's status and usage lines no longer carry a rate. Usage lines are `item` + `quantity` + `unit`, and the bound check prices the lease at your cheapest machine row that fits the shape, as RelayRunner does.

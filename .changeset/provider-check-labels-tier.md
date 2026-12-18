---
"@relayrunner/provider-check": minor
---

Price file rows drop `rate` and may carry `labels` and `tier`. A row is named by its shape and tier (such as `linux-x64-4cpu-16gib`), so `--rate` is now `--row <key>`. A tiered row is never picked for a lease, matching how RelayRunner prices leases at standard rows only.

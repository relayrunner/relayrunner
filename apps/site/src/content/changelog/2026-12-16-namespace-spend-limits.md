---
title: Spend limits on Namespace steps
date: 2026-12-16
type: Feature
description: Namespace steps in your runner order can now take a monthly or one-time spend limit.
---

- **Namespace has list prices.** A Namespace step can now carry a spend limit, like other hosted providers. Jobs on a sized label (such as `nscloud-ubuntu-24.04-amd64-4x16`) are priced from Namespace's unit minutes for that shape.
- **Runner profiles too, once connected.** A `namespace-profile-…` label doesn't say its size. Connect Namespace on its provider page, and RelayRunner learns each profile's shape so those jobs count toward the limit. See [Runner order](/docs/concepts/runner-order).

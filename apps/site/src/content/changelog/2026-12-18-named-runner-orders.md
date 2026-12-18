---
title: Named runner orders
date: 2026-12-18
type: Feature
description: Keep orders by name, such as a free-only `lite` order, and pick one per job with the relay's `order` input.
---

- **Pick an order per job.** Set `order: lite` on a relay and that job walks the workspace's `lite` order instead of its repo's or the workspace's, so low-value checks or agents' runs can stay off paid steps. See [Named orders](/docs/concepts/runner-order#named-orders).
- **Edit them on the Router page.** Pick **New named order** above the order to add one as a copy of the workspace order. Owners and admins can change or remove them there, and agents can with `set_runner_order` and `remove_runner_order`.

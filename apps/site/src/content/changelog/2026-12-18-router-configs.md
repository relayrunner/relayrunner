---
title: Router configs
date: 2026-12-18
type: Feature
description: Keep router configs by name, such as a free-only `lite`, and pick one per job with the relay's `router` input.
---

- **Pick a router config per job.** Set `router: lite` on a relay and that job walks the `lite` config's order instead of its repo's or the workspace's, so low-value checks or agents' runs can stay off paid steps. See [Router configs](/docs/concepts/runner-order#router-configs).
- **Edit them on the Router page.** Pick **New router config** above the order to add one, starting from a copy of the workspace order. Owners and admins can change or remove them there, and agents can with `set_runner_order` and `remove_router_config`.

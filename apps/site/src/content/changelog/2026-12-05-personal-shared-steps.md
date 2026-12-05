---
title: Personal and shared runners as separate steps
date: 2026-12-05
type: Feature
description: The runner order can send jobs to personal runners and shared runners at different points, or leave one of them out.
---

- **Pick which machines the step takes.** The Self-hosted step's button switches between **Personal and shared** (the default, as it works today), **Personal runners only** and **Shared runners only**. Existing orders don't change.
- **Give each its own place.** Once Self-hosted takes one kind, **Add runner** adds the other as its own step, so personal runners can go first and shared runners after GitHub, or the other way round.
- **Leave one out.** Keep only one kind in the order, and the Router never sends jobs to the other. Re-runs and jobs waiting for a busy machine keep to the same kind.
- **Agents too.** The MCP server's `set_runner_order` takes `runners: "personal"` or `"shared"` on a `machine` step. See [Runner order](/docs/concepts/runner-order).

---
title: Skip a hosted step when jobs wait
date: 2026-12-22
type: Feature
description: Pick how long jobs may wait on a hosted runner before new ones go to the next step in your runner order.
---

- **Send new jobs on.** Open a hosted step's **⋯** menu on the **Router** page and pick a wait, such as 10 minutes. While 3 or more jobs have waited longer than that there, new jobs go to the next step. It's off until you pick one. See [Skip a step when jobs wait](/docs/concepts/runner-order#skip-a-step-when-jobs-wait).
- **From the CLI and agents.** Add `:wait=10m` to a step in `relayrunner order set`, or ask an agent connected to the MCP server to set `maxWait`.

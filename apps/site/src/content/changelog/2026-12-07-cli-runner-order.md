---
title: Runner orders from the terminal
date: 2026-12-07
type: Feature
description: Read and change a workspace's or a repo's runner order with relayrunner order.
---

- **Read an order.** `relayrunner order` shows the workspace's steps, their caps and which are skipped. `--repo` shows the order one repo's jobs walk, and `--json` prints all of it.
- **Change it.** `relayrunner order set` replaces the steps, such as `machine github:80% 'runloft:$5'`, after you confirm. `order reset --repo` puts a repo back on the workspace's order.
- **Approve it once.** The first command signs the CLI in from your browser. It shows in Settings › Agents, where you allow it to make changes or disconnect it. See [CLI](/docs/reference/cli#order).
- **Caps a provider doesn't take are refused.** Saving `depot:80%` now fails with a reason, from the CLI, the MCP tools or the API, instead of saving Depot without the cap.

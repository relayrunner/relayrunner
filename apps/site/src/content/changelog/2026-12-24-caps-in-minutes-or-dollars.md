---
title: Cap a provider in minutes or dollars
date: 2026-12-24
type: Feature
description: Stop a runner provider partway through its free minutes, or let it spend a set amount after they run out.
---

- **Pick minutes or dollars.** Open the cap on a GitHub-hosted, Blacksmith, Groundbox, Checklane, Jog or Avrea step on the **Router** page and enter an amount. See [Caps](/docs/concepts/runner-order#caps).
- **Dollars start after the free minutes.** With a $20 cap set on the **Router** page, a step uses the provider's free minutes and then up to $20 more. Caps you already saved keep counting the free minutes until you enter an amount again.
- **From the CLI and agents.** Use `github:1500min` or `'blacksmith:$5:past-free'` in `relayrunner order set`, or ask an agent connected to the MCP server to set `limit.minutes` or `spendLimit.pastFree`.

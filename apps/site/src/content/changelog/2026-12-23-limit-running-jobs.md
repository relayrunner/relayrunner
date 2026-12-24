---
title: Send jobs on when a provider is full
date: 2026-12-23
type: Feature
description: Set how many vCPU or jobs a hosted runner takes at once, and new jobs go to the next step as soon as it's full.
---

- **Limit running jobs.** Open a hosted step's **⋯** menu on the **Router** page, choose **Limit running jobs** and enter your plan's limit, such as 32 vCPU or 20 jobs. A new job that wouldn't fit goes to the next step right away. See [Limit running jobs](/docs/concepts/runner-order#limit-running-jobs).
- **From the CLI and agents.** Add `:max=32vcpu` or `:max=20jobs` to a step in `relayrunner order set`, or ask an agent connected to the MCP server to set `maxRunning`.
- **A warning for GitHub-hosted steps with no cap.** GitHub fails jobs it already has once it blocks your account's minutes. The **Router** page now says so when a GitHub-hosted step has no cap.

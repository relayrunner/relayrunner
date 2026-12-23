---
title: Suggested running limits
date: 2026-12-23
type: Feature
description: The Router page suggests a running limit when jobs keep waiting on a provider, with your GitHub plan's number filled in.
---

- **A suggestion where jobs wait.** When 10 or more jobs waited over 10 minutes on a provider in the last 7 days, its step on the **Router** page says so and offers a running limit. New jobs then go to the next step once the provider is full.
- **Your GitHub plan's number.** For GitHub-hosted steps the limit is filled in when RelayRunner knows your plan, such as 60 jobs on Team. For other providers, you enter your plan's number.
- **Still off by default.** Nothing changes where your jobs run until you set a limit and save. See [Limit running jobs](/docs/concepts/runner-order#limit-running-jobs).

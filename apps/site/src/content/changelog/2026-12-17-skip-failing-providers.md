---
title: The Router skips providers that fail jobs in setup or start them late
date: 2026-12-17
type: Reliability
description: Hosted providers that fail jobs before their first step, or leave a repo's jobs waiting 10 minutes, now get skipped until a later job works there.
---

- **Jobs failing in setup count.** When a hosted provider fails 3 jobs in a row in **Set up job**, such as after its free minutes run out, the Router skips it and sends jobs to the next step until a trial job gets past setup. See [When a provider stops picking up jobs](/docs/concepts/routing#when-a-provider-stops-picking-up-jobs).
- **Slow starts stick.** A provider that left a repo's job waiting 10 minutes stays skipped for that repo even while it starts the jobs that were already waiting there. Its next job also gets the full 10 minutes again, instead of being ended after a minute with a message about its GitHub App.

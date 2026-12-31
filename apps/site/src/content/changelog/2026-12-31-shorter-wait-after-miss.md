---
title: Jobs leave a stuck provider sooner
date: 2026-12-31
type: Reliability
description: After a provider misses a job in a repo, later jobs that try it move on after a minute until it runs one again.
---

- **A minute instead of 10.** When a provider that usually runs your jobs leaves one waiting for 10 minutes, the Router skips it and later sends one job back to try it. That job used to wait up to 10 minutes too. Now it moves after a minute if another runner in your order can take it. See [When a provider can't see the repo](/docs/concepts/routing#when-a-provider-cant-see-the-repo).
- **Back to normal by itself.** Once the provider runs a job in the repo again, its jobs get the longer wait back.

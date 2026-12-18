---
title: Re-runs move off skipped providers
date: 2026-12-18
type: Reliability
description: A job that Re-run failed jobs sends back to a provider the Router skips now picks another runner once it fails setup there.
---

- **Re-runs leave skipped providers.** **Re-run failed jobs** sends a job straight back to the provider it had. When the Router now skips that provider and the job fails setup there again, the relay runs again once the run finishes, so the job goes to the next step in your runner order. This works with automatic retries on or off. See [Re-running a job](/docs/concepts/routing#re-running-a-job).
- **Relays with `jobs` too.** A relay that routed several jobs runs again in the same case, and when a provider doesn't pick up a job after **Re-run failed jobs**. Running it again re-runs all of its jobs, the same as **Re-run all jobs**.

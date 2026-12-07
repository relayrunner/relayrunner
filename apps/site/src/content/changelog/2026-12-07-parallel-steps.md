---
title: Signals for steps that could run at once
date: 2026-12-07
type: Feature
description: Two new Speed signals point to setup and service waits that GitHub's parallel and background steps would shorten.
---

- **Setup runs one step at a time.** Jobs that install packages, system packages or container images one after another show how many minutes a `parallel` group would save. See [Signals](/docs/dashboard/signals#setup-runs-one-step-at-a-time).
- **Waiting for a service to start.** Jobs that sleep or poll until a server or database is up show the minutes spent waiting, which a `background` step started earlier would cut. See [Signals](/docs/dashboard/signals#waiting-for-a-service-to-start).
- **Jobs that already run steps at once read correctly.** Steps that ran at the same time share that time on the Performance page, so a job's phases add up to the time it took, and exported logs go under the step that wrote them.
- **`relayrunner init` reads `parallel` groups.** A publish or cloud sign-in step inside a group still marks the job as a deploy.

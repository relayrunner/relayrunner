---
title: Jobs keep their place when a provider is full
date: 2026-12-23
type: Reliability
description: The Router no longer fails a waiting job after 10 minutes when the provider is only full and the job can't be moved.
---

- **Fewer failed jobs in a backlog.** When a provider is still starting or running your other jobs, a job that waits longer than 10 minutes stays in line if ending it wouldn't send it anywhere else. Jobs the Router can move still go to the next step. See [When a provider can't see the repo](/docs/concepts/routing#when-a-provider-cant-see-the-repo).
- **No more mix-ups between runs.** Moving one stuck job could end another run's job that waited for the same runner. The Router now leaves the stuck job in line when that could happen on a full provider.

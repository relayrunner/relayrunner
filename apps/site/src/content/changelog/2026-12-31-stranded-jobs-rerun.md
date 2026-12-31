---
title: Jobs whose machine never came back run somewhere else
date: 2026-12-31
type: Reliability
description: When no machine takes a waiting job, the Router now re-runs its relay so the job can go to the next runner in your order.
---

- **No more re-running by hand.** When your machines stayed offline for 5 minutes, a machine's runner kept failing to start, or you paused the runner a job was waiting for, the job used to fail and wait for you. The Router now re-runs its relay once the run finishes, so the job can go to another runner in your order. See [When every machine is busy](/docs/concepts/routing#when-every-machine-is-busy).
- **The job says what happens next.** Its message on GitHub tells you whether it's being re-run or needs **Re-run all jobs**.

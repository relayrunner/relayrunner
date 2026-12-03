---
title: Jobs skip machines with full disks
date: 2026-12-03
type: Feature
description: The Router now skips a self-hosted machine whose jobs keep failing in setup, such as when its disk is full, and sends jobs to the next step in your runner order.
---

- **Full disks are caught on the first job.** When a job fails because its machine ran out of disk, the Router stops sending jobs there. Other setup failures count after 3 in a row.
- **Covers runners you added from GitHub.** RelayRunner can't see their disks, so it reads the failed job instead.
- **Back on its own.** One job goes back to try the machine after 10 minutes, and a job that gets past setup puts it back in use. The machine's card on the Runners page shows why it's skipped, with **Try again now**. See [When a machine keeps failing jobs in setup](/docs/concepts/routing#when-a-machine-keeps-failing-jobs-in-setup).

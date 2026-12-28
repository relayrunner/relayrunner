---
title: Stuck jobs move on in runs with several relays
date: 2026-12-25
type: Reliability
description: When a provider doesn't start a job, the Router now re-runs the relay that sent it there, even when the run has other relays.
---

- **The right relay runs again.** A job that a provider never started used to need **Re-run all jobs** when several relays in the run had routed jobs. The Router now re-runs only the relay that sent the job there, so it can go to the next step. If two relays sent jobs to the same runner label, you still re-run it yourself. See [When a provider can't see the repo](/docs/concepts/routing#when-a-provider-cant-see-the-repo).
- **Clearer messages.** A job the Router ended by mistake now says when it won't be re-run for you, which happens once a run has been re-run twice.

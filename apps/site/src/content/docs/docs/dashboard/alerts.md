---
title: Email alerts
description: Get an email when a shared runner goes offline, runs low on disk, or jobs can't find a runner.
---

Owners and admins of a workspace get an email when something in it needs a fix:

- **Offline runners**: a shared runner that isn't a laptop, or a runner added from GitHub, stays offline for 15 minutes.
- **Runner problems**: a shared runner has less than 5 GB of disk left or was removed on GitHub, or the Router skips a runner because its jobs keep failing in setup.
- **Jobs that can't be routed**: 3 or more jobs in an hour find no runner in your order they can use. The email names the repos most of them came from and their most common reason, and the Router page's **Couldn't route** card shows every reason.
- **Relay limits**: your workspace passes its [relay limit](/docs/concepts/runner-order#relay-limits) for the minute or, on the Free plan, the day. The email for the daily limit links to the Plan page, where you can upgrade. It shares the switch for jobs that can't be routed.
- **Integration problems**: the GitHub App is paused, a provider rejects its API token, or a telemetry export or log archive paused.

## How often they arrive

You get one email when a problem starts, then up to two reminders over the next week while it lasts. Problems found at the same time arrive in one email. A runner that comes back and drops again within a week continues the same schedule, so a machine that restarts every night doesn't email every night.

When many more jobs can't be routed after the first email, the first reminder comes early and says how many. That takes 25 more jobs, or 5 times as many as the first email said if that's higher.

## On the Overview page

While 3 or more jobs couldn't find a runner in the past 24 hours, the dashboard's **Overview** page opens with a warning for everyone in the workspace. It says how many jobs couldn't run and the most common reason, with a link to where you fix it and one to the failed jobs. It goes away once fewer than 3 jobs have failed that way in the past 24 hours.

## Turn alerts off

Each kind has its own switch in **Account settings → Email**. If you own or admin more than one workspace, you can turn each one off per workspace. Every alert email also has an unsubscribe link for that workspace. An [AI agent](/docs/reference/mcp) with Allow changes on can change these for you too, one workspace at a time.

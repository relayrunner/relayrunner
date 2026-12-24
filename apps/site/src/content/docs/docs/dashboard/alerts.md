---
title: Email alerts
description: Get an email when a shared runner goes offline, runs low on disk, or jobs can't find a runner or wait a long time for one.
---

Owners and admins of a workspace get an email when something in it needs a fix:

- **Offline runners**: a shared runner that isn't a laptop, or a runner added from GitHub, stays offline for 15 minutes.
- **Runner problems**: a shared runner has less than 5 GB of disk left or was removed on GitHub, or the Router skips a runner because its jobs keep failing in setup.
- **Jobs that can't be routed**: 3 or more jobs in an hour find no runner in your order they can use. The subject says what's wrong, such as "build-mac was paused, so 12 jobs couldn't run". The email names the repos most of the jobs came from, and the Router page's **Couldn't route** card shows every reason.
- **Long job waits**: 3 or more routed jobs have each waited over 30 minutes for a runner, or one has waited over 2 hours. See [When jobs wait a long time](#when-jobs-wait-a-long-time).
- **Relay limits**: your workspace passes its [relay limit](/docs/concepts/runner-order#relay-limits) for the minute or, on the Free plan, the day. The email for the daily limit links to the Plan page, where you can upgrade. It shares the switch for jobs that can't be routed.
- **Integration problems**: the GitHub App is paused, a provider rejects its API token, or a telemetry export or log archive paused.

## How often they arrive

You get one email when a problem starts, then up to two reminders over the next week while it lasts. Problems found at the same time arrive in one email. A runner that comes back and drops again within a week continues the same schedule, so a machine that restarts every night doesn't email every night.

When many more jobs can't be routed after the first email, the first reminder comes early and says how many. That takes 25 more jobs, or 5 times as many as the first email said if that's higher.

## When jobs wait a long time

The email's subject says what the jobs wait for and how long the longest has waited, such as "build-mac is busy, so 12 jobs have waited up to 2 hours". The email gives the likely reason and what to do about it:

- **Your machines are busy.** The email names them and says why the other steps in your [runner order](/docs/concepts/runner-order) couldn't take the jobs, such as a provider that was over its minutes limit. Fix one of those or connect another machine.
- **A machine may be stuck.** It says it's full, but no job has run on it for 30 minutes. Restart `relayrunner connect` or the Mac app on it. If its version is older than 0.40, the email asks you to update first, because newer versions clear stuck jobs on their own.
- **A provider hasn't started the jobs.** They may be in line behind your other jobs there. You can have new jobs [skip the step when jobs wait](/docs/concepts/runner-order#skip-a-step-when-jobs-wait). For a provider RelayRunner starts each runner on, such as Modal, the email says how to send the jobs through your runner order again.

Laptops and personal runners count here, unlike in the offline email. Time a job spends waiting for an approval or a concurrency group doesn't count.

## On the Overview page

While 3 or more jobs couldn't find a runner in the past 24 hours, the dashboard's **Overview** page opens with a warning for everyone in the workspace. Like the email's subject, it leads with the most common cause and how many jobs it stopped, such as "GitHub-hosted was over its minutes limit, so 121 jobs couldn't run". When no single cause stopped at least half of the jobs, both only say how many couldn't run. The warning links to where you fix it and to the failed jobs. It goes away once fewer than 3 jobs have failed that way in the past 24 hours.

## Turn alerts off

Each kind has its own switch in **Account settings → Email**. If you own or admin more than one workspace, you can turn each one off per workspace. Every alert email also has an unsubscribe link for that workspace. An [AI agent](/docs/reference/mcp) with Allow changes on can change these for you too, one workspace at a time.

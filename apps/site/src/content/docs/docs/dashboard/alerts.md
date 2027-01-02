---
title: Alerts
description: Get an email or a Telegram, Slack or Discord message when a runner goes offline, jobs wait a long time or a provider stops starting them.
---

Owners and admins of a workspace get an email when something in it needs a fix:

- **Offline runners**: a shared runner that isn't a laptop, or a runner added from GitHub, stays offline for 15 minutes.
- **Runner problems**: a shared runner has less than 5 GB of disk left or was removed on GitHub, or the Router skips a runner because its jobs keep failing in setup.
- **Jobs that can't be routed**: 3 or more jobs in an hour find no runner in your order they can use. The subject says what's wrong, such as "build-mac was paused, so 12 jobs couldn't run". The email names the repos most of the jobs came from, and the Router page's **Couldn't route** card shows every reason.
- **Long job waits**: 3 or more routed jobs have each waited over 30 minutes for a runner, or one has waited over 2 hours. See [When jobs wait a long time](#when-jobs-wait-a-long-time).
- **A provider that stops starting jobs**: the last 3 or more jobs you sent to one of a hosted provider's runner types waited over 10 minutes without a runner, or failed in setup. See [When a provider stops starting jobs](#when-a-provider-stops-starting-jobs). It shares the switch for long job waits.
- **Relay limits**: your workspace passes its [relay limit](/docs/concepts/runner-order#relay-limits) for the minute or, on the Free plan, the day. The email for the daily limit links to the Plan page, where you can upgrade. It shares the switch for jobs that can't be routed.
- **Integration problems**: the GitHub App is paused, a provider rejects its API token, a telemetry export or log archive paused, or a chat that gets your alerts paused.

## How often they arrive

You get one email when a problem starts, then up to two reminders over the next week while it lasts. The subject of the last one starts with "Last reminder". Problems found at the same time arrive in one email. A runner that comes back and drops again within a week continues the same schedule, so a machine that restarts every night doesn't email every night.

A machine that's skipped because its jobs keep failing in setup, such as one with a nearly full disk, can get a job through now and then and fail the next. You get one email when it starts, a reminder 2 days later and a last one 4 days after that, which say how many times it has happened. Once it goes 3 days without being skipped, the next failure emails you right away again.

When many more jobs can't be routed after the first email, the first reminder comes early and says how many. That takes 25 more jobs, or 5 times as many as the first email said if that's higher.

If an email you expected never arrived, check your spam folder and [allow our sending domains](/docs/dashboard/workspaces#emails).

## When jobs wait a long time

The email's subject says what the jobs wait for and how long the longest has waited, such as "build-mac is busy, so 12 jobs have waited up to 2 hours". The email gives the likely reason and what to do about it:

- **Your machines are busy.** The email names them and says why the other steps in your [runner order](/docs/concepts/runner-order) couldn't take the jobs, such as a provider that was over its minutes limit. Fix one of those or connect another machine.
- **A machine may be stuck.** It says it's full, but no job has run on it for 30 minutes. Restart `relayrunner connect` or the Mac app on it. If its version is older than 0.40, the email asks you to update first, because newer versions clear stuck jobs on their own.
- **A provider hasn't started the jobs.** They may be in line behind your other jobs there. You can have new jobs [skip the step when jobs wait](/docs/concepts/runner-order#skip-a-step-when-jobs-wait). For a provider RelayRunner starts each runner on, such as Modal, the email says how to send the jobs through your runner order again.

Laptops and personal runners count here, unlike in the offline email. Time a job spends waiting for an approval or a concurrency group doesn't count.

## When a provider stops starting jobs

The email's subject names the provider, such as "Depot isn't starting your jobs". The Router [skips that runner type](/docs/concepts/routing#when-a-provider-stops-picking-up-jobs) and sends new jobs to the next step in your runner order. It tries the provider again with one job at a time, and the alert clears once a job starts there. If nothing else in your order can take a job, it still goes to that provider as a last resort.

When many jobs across RelayRunner on the same kind of runner aren't starting either, the alert says so: more than 10% or more than 20% of them in the last 24 hours. That points to the provider. It can take a while to show in a new outage, because it only counts jobs that have ended. [How that's worked out](/docs/reference/privacy#platform-wide-numbers).

Check the provider's status page first, then your plan limits and billing there. If it goes on, turn the step off on the Router page or add another provider after it. The alert also clears a day after the last job was sent there.

## Post alerts to a chat

Your workspace can also post its alerts to Telegram, Slack or Discord. An owner or admin adds a chat in **Settings → Notifications → Chat** and picks which alerts go there:

- **Telegram**: make a bot with [@BotFather](https://t.me/BotFather) and add it to the group or channel. To get the messages yourself, start a chat with the bot instead. Then paste the bot's token. The chats the bot heard from in the last day show up in a menu, and you pick one. If yours isn't there, press **Enter a chat ID** and type its ID, such as `-1001234567890`, or a public channel's name, such as `@your_channel`.
- **Slack or Discord**: make an incoming webhook for the channel and paste its URL. To post to a Discord thread, add `?thread_id=` and the thread's ID to the end.

Adding a chat posts a first message there, and saves the chat once that message arrives. The token or webhook is stored encrypted and never shown again. A workspace can post to up to 5 chats.

Each chat shows how many alerts it gets, and whether it's failing or paused. Open that menu to see or change which ones. **Pause** stops its alerts until you press **Resume**. Emails still go out.

A chat gets an alert when its email goes out, with the same reminders, whatever each person chose for their own email. When a message can't be delivered, the Chat card says why. After three days or more without one getting through, the chat pauses and owners and admins get an email. Fix the bot or webhook, then press **Resume**, which posts a test message and starts the chat again once it arrives. If the token or webhook URL changed, remove the chat and add it again.

A chat can also get the **weekly CI digest**: on Mondays, last week's CI minutes, runs, spend and what changed, as the email says them. Tick **Weekly CI digest** when you add the chat, or later in its alerts menu.

**Failed jobs** only go to chats, and they're off until you turn them on. About a minute after a run on a repo's default branch ends, a chat that asks for them gets one message with the jobs that failed, with links to the first 5. In a run that goes on for longer, a failed job waits up to 30 minutes for the others. Runs for pull requests aren't included.

## Ask an agent or the CLI

You can read the same alerts without waiting for an email:

- **An [AI agent](/docs/reference/mcp)** connected to RelayRunner has a `list_alerts` tool. Its other answers about your runners, runs and activity mention an open alert too, so it can tell you while it's working on something else.
- **The CLI** lists them with [`relayrunner alerts`](/docs/reference/cli#alerts). Add `--json` for a script.

Both show what's wrong, since when and how to fix it, to anyone in the workspace. Your email settings don't change what they show.

## On the Overview page

While 3 or more jobs couldn't find a runner in the past 24 hours, the dashboard's **Overview** page opens with a warning for everyone in the workspace. Like the email's subject, it leads with the most common cause and how many jobs it stopped, such as "GitHub-hosted was over its minutes limit, so 121 jobs couldn't run". When no single cause stopped at least half of the jobs, both only say how many couldn't run. The warning links to where you fix it and to the failed jobs. It goes away once fewer than 3 jobs have failed that way in the past 24 hours.

## Send a workspace's emails to another address

Emails go to your account's address, the one GitHub gave us when you signed up. If you own or admin a workspace, you can pick another one for it, such as your work address for your company's workspace:

1. Open **Settings → Notifications** and find the workspace under **Send to**.
2. Pick **Another address**, type it in and press **Send link**.
3. Open the email we send there and confirm the address. The link works for a day.

Until you confirm it, the workspace's emails keep going to your account's address. After that, its alerts, weekly CI digest and failed auto top-up notices go to the new one. You can pick a confirmed address for your other workspaces without another link.

This only changes where your own emails go. New machine notices and other security emails always go to your account's address.

## Turn alerts off

Each kind of email has its own switch in **Settings → Notifications**. If you own or admin more than one workspace, you can turn each one off per workspace. Every alert email also has an unsubscribe link for that workspace. An [AI agent](/docs/reference/mcp) with Allow changes on can change these for you too, one workspace at a time.

To stop posting to a chat, an owner or admin removes it on the same page.

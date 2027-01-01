---
title: FAQ
description: Common questions about RelayRunner.
---

## Is RelayRunner free?

Yes, up to 10,000 relays a day. Past that, the Paid plan is $25 a month and includes 25,000 relays a day. Plans are based on relays, not minutes. RelayRunner is also open source, and the core routing will stay that way. See [Pricing](/docs/reference/pricing).

## Do I pay RelayRunner for runner minutes?

No. Your machines are yours, and hosted providers bill you directly under your own accounts. A routed job only gets a label.

## Do relay jobs use minutes?

No. A relay job finishes in about a second, without a runner. Optimized checks don't use minutes either.

## Does it work with my existing GitHub Actions workflows?

Yes. Each routed job gets a relay job in front of it and a `runs-on` that reads its answer. Steps, check names and logs stay the same. See [GitHub Actions](/docs/get-started/github-actions).

## Do caches carry over when a job switches providers?

No. Each runner keeps its own caches, and they work as they do today. The relay only picks where a job runs. It doesn't share caches between runners or weigh them when it picks.

- **`actions/cache`** saves to GitHub, so GitHub-hosted runners and your own machines can all restore it. Some hosted providers keep it on their own storage instead, and those caches stay with that provider.
- **A Mac with Apple silicon** runs each job in a fresh VM, but each repo keeps its tool caches, such as npm's or Cargo's, and its Docker images on the Mac between jobs. Only jobs from the default branch save to them. See [Tool caches](/docs/runners/self-hosted#tool-caches).
- **A Linux machine with the sandbox** keeps tool caches per repo the same way, but its Docker starts empty for every job. See [Isolated jobs on Linux](/docs/runners/self-hosted#isolated-jobs-on-linux).
- **Intel Macs, and Linux machines without the sandbox,** start each job in a clean work folder, but caches in your home folder, such as npm's or Cargo's, stay between jobs.

A job that moves to a different runner may start with a cold cache. To keep it warm, keep the job on one provider with [Try first](/docs/reference/relay-inputs#auto-sizes).

## What happens when every runner is busy?

The job goes to the next step in your runner order. If no later step can take it, it waits for a free slot on your machines instead of failing. See [When every machine is busy](/docs/concepts/routing#when-every-machine-is-busy).

## Can I change a job's runner size without a commit?

Yes. Pick the job's size on the Router page, such as 4 vCPU instead of 2, and the next run uses it on whichever provider takes the job. See [Auto sizes](/docs/reference/relay-inputs#auto-sizes).

## What happens when my laptop is closed?

Jobs go to the next step in your runner order, usually GitHub-hosted, with nothing to change. A job that was running when it closed stops. Re-run it and it routes again (see [Re-running a job](/docs/concepts/routing#re-running-a-job)), or turn on [automatic retries](/docs/concepts/routing#automatic-retries) to have the Router re-run it for you.

## Do I need to keep a terminal open?

On a Mac, no: [RelayRunner for Mac](/docs/get-started/mac-app) keeps it online from the menu bar. Elsewhere, `relayrunner connect` is the on/off switch, and the machine takes jobs while it runs.

## Can a job read the files on my computer?

On a Mac with Apple silicon, no. Each job runs in its own Linux VM that sees none of your files. On Linux, after `relayrunner sandbox setup`, each job runs in its own sandbox that sees none of your files either. On Intel Macs, and on Linux without the sandbox, a job runs as you, like on any self-hosted runner, so route jobs only from repos you trust. See [Security](/docs/reference/security).

## Does it work with public repositories?

Public repos can use relays to choose between hosted providers, and optimized checks. Their jobs never run on your machines.

## Does it work on Windows?

You can route jobs to [hosted Windows runners](/docs/reference/relay-inputs) with `os: windows` or a Windows runner label. To connect your own machine with `relayrunner connect`, use macOS or Linux on x64 or ARM64. The machine agent doesn't run on Windows.

## Can GitHub Actions fall back to another runner when GitHub is at capacity?

Yes. [Set a job limit or wait threshold](/docs/guides/github-actions-capacity) on GitHub-hosted and allow a second runner. New jobs can use that runner. Jobs already waiting on GitHub-hosted stay there. [Queued job recovery](/docs/guides/queue-recovery) works differently for third-party providers.

## Can I use it with GitHub Enterprise Server?

Not yet. It works with organizations and personal accounts on github.com.

## Can I route a matrix job?

Yes, on hosted runners. Self-hosted machines don't take routed matrix legs yet, but a matrix can still run on them with their labels straight in `runs-on`. See [Matrix jobs](/docs/reference/relay-inputs#matrix-jobs) for each setup.

## Can my teammates' jobs run on my laptop?

Only if you share it with **anyone**. A new machine only runs jobs you started.

## Does RelayRunner see my code or secrets?

No. Jobs on your machines use GitHub's own runner, which talks to GitHub directly. See [Data and privacy](/docs/reference/privacy).

## Can I run RelayRunner myself?

The code is on [GitHub](https://github.com/relayrunner/relayrunner). The hosted service at app.relayrunner.dev is the supported way to use it today.

## What providers does it support?

It routes to your own machines, existing self-hosted runners, GitHub-hosted runners, and hosted providers such as Blacksmith, Depot and Namespace. See [Providers](/docs/runners/providers).

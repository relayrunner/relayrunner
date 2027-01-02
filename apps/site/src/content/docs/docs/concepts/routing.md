---
title: Routing
description: How a GitHub Actions job opts in to routing, and how the relay picks its runner.
sidebar:
  label: How routing works
---

A job opts in to routing with a relay job. The relay names the runners the job may use, and gets one of them back.

## The relay job

```yaml
jobs:
  relay-test:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      os: linux

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps: ...
```

Tell the relay what the job needs, and every provider in your runner order can take it. `os` is `linux`, `macos` or `windows`. Each hosted provider gets its smallest runner that fits, and a machine fits when it has the OS. Pick the job's size on the Router page, or add `cpus`, such as `cpus: 4`, to set it in the file. `arch` picks `x64` or `arm64`. See [What the job needs](/docs/reference/relay-inputs#what-the-job-needs).

## What happens on a push

1. The relay job is queued on GitHub with `runs-on: relayrunner`.
2. GitHub tells RelayRunner, which answers the relay itself. It runs no steps and bills no minutes. This takes about a second.
3. The relay goes down your workspace's [runner order](/docs/concepts/runner-order) from the top. It skips any provider with nothing that fits the job, or that a [pinned](#pinning-a-runner) relay didn't name, and picks the first one that can take the job now.
4. The relay finishes with a `runner` output: a one-time label for a machine, or the job's own label for a hosted provider.
5. Your job runs on that label. A machine gets a fresh one-job runner for it.

If your machines are busy and nothing else fits, the job waits for one. See [When every machine is busy](#when-every-machine-is-busy). If nothing fits at all, the relay fails with the reason and the job doesn't start. See [When nothing fits](#when-nothing-fits).

## Pinning a runner

:::caution
A pinned job runs only on the runners you name, so the Router can't pick a cheaper or free one.
:::

To use a specific runner instead, the relay takes one input per provider:

```yaml
with:
  machine: macOS, ARM64
  github: macos-latest
```

- **`machine`**: labels a self-hosted machine must have, all of them. `self-hosted` accepts any machine.
- **`github`**: a GitHub-hosted label, such as `ubuntu-latest`.
- **A hosted provider's input**, such as `depot` or `blacksmith`: one of that provider's labels, such as `depot-ubuntu-24.04`. See [Hosted providers](/docs/runners/hosted).

Set one to `auto`, such as `blacksmith: auto`, to pick the job's size on the Router page instead of in the file. See [Exact labels](/docs/reference/relay-inputs#exact-labels) for the details.

## Which machine

The self-hosted step takes a machine that is online, idle, not paused, has every `machine` label, and is shared with whoever started the job. Your own machines come first for your jobs. A machine takes jobs while it has a free slot (see [Jobs at once](/docs/runners/self-hosted#jobs-at-once)).

A runner you added from GitHub also takes jobs whose `runs-on` names its labels directly. When GitHub already has such a job queued for an idle runner, the Router counts that runner as busy, since GitHub is about to give it the older job. When two or more added runners fit a job, the job asks for a shared `rr-pool-` label on all of them, so whichever is free first takes it.

## Rules that always apply

- **Public repos never run on machines.** The self-hosted step is skipped for them.
- **A provider missing from the runner order is never used**, even if the relay names it.
- **One relay routes one job.** If two jobs share one relay's output and it picks a self-hosted machine, a sandbox or a provider paid from your balance, only the first runs. Give each job its own relay, or route several jobs from one relay with [`jobs`](/docs/reference/relay-inputs#several-jobs-from-one-relay). A matrix has [its own setup](/docs/reference/relay-inputs#matrix-jobs).

## When a provider stops picking up jobs

If a hosted provider's runner type leaves 3 jobs in a row waiting 10 minutes with no runner, or fails them in **Set up job** before any of their steps, the Router skips it and sends jobs to the next step instead. This covers outages, network trouble, and an account that ran out of free minutes or hit its spend cap. A job that runs its steps and fails doesn't count.

After 10 minutes, the Router sends one job back to try it. If that job gets past setup, the runner type is back in use. If not, the Router waits twice as long before the next try, up to an hour.

The Router page shows each runner type it's skipping, with a **Try again now** button for owners and admins. When no other step can take a job, the Router still sends it to the skipped runner type rather than failing the relay. The job's route in **Activity** says it went there as a last resort, with why each other step couldn't take it.

Owners and admins get [an email](/docs/dashboard/alerts#when-a-provider-stops-starting-jobs) when this starts, and agents and the CLI can list it as an open alert.

**Re-run failed jobs** on GitHub sends a job straight back to the provider it had. If that provider fails it in setup again while the Router skips it, the relay runs again once the run finishes, so the job goes to the next step. This happens whether or not automatic retries are on.

### When a provider starts jobs slowly

A provider at its limit still starts jobs, only later, so the Router doesn't count it as stopped. If you know the limit, [set it on the step](/docs/concepts/runner-order#limit-running-jobs), and new jobs go to the next step once it's full. To send new jobs to the next step while others wait there, set how long they may wait on that step. See [Skip a step when jobs wait](/docs/concepts/runner-order#skip-a-step-when-jobs-wait).

### When a machine keeps failing jobs in setup

A self-hosted machine can stay online and idle while every job it takes fails in GitHub's **Set up job** step, for example when its disk is full. The Router watches for that on your connected machines and on runners you added from GitHub.

If a job fails because the machine ran out of disk, the Router skips the machine right away. Any other setup failure counts after 3 in a row. Jobs then go to the next step in your runner order. The same timer applies: one job goes back to try it after 10 minutes, and the wait doubles up to an hour. A job that gets past setup puts the machine back in use. Once you've fixed the machine, **Try again now** on the Runners page sends it the next job without waiting for the timer.

While a machine is skipped, it shows under **Needs attention** on the Runners page, and the workspace's owners and admins get an email. They get up to two reminders over the next week while it stays skipped or keeps being skipped again. A machine that keeps being skipped stays there while jobs get through again, until it has gone 3 days without a problem. Its panel says what went wrong, how often and what to do. Turn these emails off under **Runner problems** in Settings › Notifications. See [Alerts](/docs/dashboard/alerts) for the others.

Machines you connect with the CLI or the Mac app also report their free disk. When one has less than 5 GB left, it shows under **Needs attention** before jobs start failing.

**Re-run failed jobs** on GitHub reuses the earlier pick, so a job that went to a runner you added from GitHub goes straight back to it. If it fails setup there again while the Router skips that runner, RelayRunner re-runs the relay once the run finishes, so the job picks another runner. This happens whether or not automatic retries are on.

When no other step can take a job, the Router still sends it to the machine rather than failing the relay. Jobs whose `runs-on` names the machine directly don't go through the Router, so free up the machine's disk to get those running again.

### When a provider can't see the repo

This recovery path applies to third-party providers. Jobs already queued on GitHub-hosted runners stay there. For GitHub capacity issues, [send new jobs to a fallback](/docs/guides/github-actions-capacity). To check an existing job, [identify its queue and relay](/docs/guides/queue-recovery).

A hosted provider only runs jobs from repos its GitHub App can access. If its app is installed on **Selected repositories** without this repo, a job sent there would wait with nothing to pick it up.

If an eligible job stays queued past the pickup window described below, the Router ends the job with a message that names the provider. Once the run finishes, it re-runs the relay, so the job goes to the next step in your runner order. The Activity page shows each of these retries. In a run with several relays, it re-runs only the relay that sent the job there, one relay at a time when several need it. When two relays sent jobs to the same runner label, it goes by the relay the stuck job lists in `needs`. It can't tell which one that was if the relay job has a `name:` of its own. A relay that routed [several jobs](/docs/reference/relay-inputs#several-jobs-from-one-relay) runs again only after **Re-run failed jobs**. Otherwise the job's message asks you to use **Re-run all jobs**.

While the Router moves a stuck job, GitHub sometimes gives it another job that's waiting for the same runner label. The Router can't hand that job back, so it ends it with a message that says it was taken by mistake, and re-runs it once the run finishes. When the Router can't tell which relay to re-run, the job goes back to the same provider. If that happens after the run has already been re-run twice, the job isn't re-run, and its message asks you to use **Re-run all jobs**. If several jobs in the run ended this way, the Router re-runs all of the run's failed jobs, including any that failed on their own.

A job whose `runs-on` names the provider's label directly has no relay to pick another runner, so the Router leaves it waiting there, even when a relay in the same run sent another job to that label. Sometimes the Router can only tell once it has taken the job. It then ends the job with a message that says so, and re-runs only that job once the run finishes.

The Router then skips that provider for that repo until a later job tries it and a runner picks it up. A provider that has already run jobs in the repo, or is running one now, gets up to 10 minutes before the Router moves the job. If it still hasn't started it by then, the Router skips the provider for that repo the same way, and only a job sent there afterward puts it back in use. Jobs that were already waiting there and start late don't count, since a provider that starts jobs one at a time can keep a few going while others wait.

Until the provider runs a job in the repo again, the jobs that try it wait only a minute there, as long as the Router can re-run the job's relay and your runner order has another step for the job. If the provider is the only one that can take the job, it still gets the 10 minutes.

When the Router re-runs a job that got stuck and no other step can take it, it doesn't send the job back to that provider, where it would get stuck again. The job fails with the reason each step couldn't take it. It does go back if the provider is starting or running your other jobs, or if you re-run it yourself.

A job stays in line past 10 minutes when the provider is only full and ending the job would do harm:

- **The Router can't re-run the job's relay**, such as when two relays sent jobs to the same runner label. Ending the job would only fail it, so it stays while the provider runs or starts your other jobs.
- **Another run's job is waiting for the same runner label.** GitHub could hand the Router that job instead, so the job stays while the provider keeps starting jobs.

The Router looks again every 10 minutes, and moves or ends the job once that's no longer true. New jobs in the repo skip the provider in the meantime. To send jobs on before a provider fills up, [limit its running jobs](/docs/concepts/runner-order#limit-running-jobs).

The Router also skips Blacksmith and Groundbox for an organization that hasn't installed their GitHub App.

To fix it, give the provider's GitHub App access to the repo in your GitHub settings.

### When a provider's own spend limit is reached

Blacksmith lets an admin set a spend limit that blocks new jobs once it's reached. Blacksmith then fails each new job before its first step, with "Blacksmith didn't run this job because Blacksmith services are paused". It can pause an account for other billing reasons too, such as used-up free minutes.

When a job fails this way, the Router skips Blacksmith for your workspace and re-runs the relay once the run finishes, so the job goes to the next step in your runner order. This happens whether or not automatic retries are on, and the Activity page shows each of these retries. If no other runner could take the job, it stays failed with Blacksmith's message. When one relay sends several jobs, they only move if nothing else in the run got to run.

After 10 minutes, one job goes to Blacksmith as a test. If Blacksmith refuses it too, the wait doubles, up to an hour. Once you raise or remove the limit or fix billing in Blacksmith, or its next billing period starts, the next test job goes through and Blacksmith takes jobs again. Since Blacksmith fails these jobs in setup, a few in a row also count against its health, as above.

### When a runner you added doesn't start a job

A runner you added from GitHub can start another job queued on its own labels before the one the Router sent it. If it hasn't started the Router's job within 5 minutes, the Router ends the job. Once the run finishes, the Router re-runs the relay, so the job goes to a later step in your runner order.

The job keeps waiting for the runner instead when:

- No later step can take it. A step with a minutes or spend limit doesn't count.
- The Router can't tell which relay to re-run, or the run has already been re-run twice.
- Other jobs are queued for the same runner through the Router.

A job that keeps waiting ends once the runner has been offline for 5 minutes. A job queued on a shared `rr-pool-` label can start on any runner in the group, so it keeps waiting while one of them is online, and ends once all of them have been offline or paused for 5 minutes.

### Turn skipping off

Skipping is on by default. To keep sending jobs to providers and machines however they've been doing, turn off **Skip runners that stop picking up jobs** under **Settings** on the Router page.

## When every machine is busy

If every machine that fits is busy and no later step in your runner order can take the job, the job waits for a free slot instead of failing. The relay passes, and the job shows as queued on GitHub until a machine has room. Jobs get free slots in the order they started waiting.

A waiting job runs as soon as a slot frees, on whichever fitting machine frees first. Cancelling the run takes it out of line, and GitHub cancels a job that waits more than 24 hours.

If the machine a job was sent to goes offline before the job starts, or its runner fails to start, the job goes back in line. A machine that stays offline for a minute counts as gone. So does a runner that hasn't connected to GitHub within 20 minutes. The machine then stops that runner, which frees its slot. This needs `relayrunner` 0.40 or later: with an older version, restart `relayrunner connect` if a machine stays busy with no jobs running.

If a job is cancelled or runs somewhere else before the runner started for it picks it up, the Router removes that runner within a few minutes, so the machine's slot frees up.

When every machine that fits is a runner you added from GitHub, GitHub holds the job instead. The Router adds a shared `rr-pool-` label to those runners and queues the job on it, so whichever runner finishes first takes the job. Pausing or removing a runner takes the label off it, so the job goes to one of the others.

If no machine that fits comes back within 5 minutes, or the job's runner fails to start three times, the job ends with the reason instead of waiting 24 hours. So does a job queued on a runner you added from GitHub when you pause that runner. Once the run finishes, the Router re-runs the relay, so the job tries the other steps in your runner order first. This happens whether or not [automatic retries](#automatic-retries) are on. You re-run the job yourself, with **Re-run all jobs**, when the Router can't tell which relay sent it or the run has already been re-run twice.

To send jobs elsewhere instead of waiting, add a step after your machines, such as `github` or a hosted provider.

## When nothing fits

The relay fails straight away with one line that names why each provider couldn't take the job, starting with the one you can act on, such as:

> No runner available: no self-hosted machine is online and idle; `github` isn't set on this relay.

The relay's log and the run's summary page show the same line, with a link to the dashboard page that fixes it. On a pull request, a **RelayRunner: couldn't route** check shows the reason too.

The job that needs the relay doesn't start. Re-run it once a machine is back, or add a fallback: give the relay a `github` label and keep GitHub-hosted in the runner order.

## When a machine goes away mid-job

Routing happens before a job starts. If you stop `relayrunner connect` or the machine sleeps while a job is running, that job fails, the same as on any self-hosted runner. A Mac doesn't go to sleep by itself during a job, but closing its lid still puts it to sleep. Turn on [automatic retries](#automatic-retries) to have the Router re-run it, or see [Re-running a job](#re-running-a-job).

To take a machine out of rotation without cutting off a running job, [pause it](/docs/runners/self-hosted#pause) first.

## Re-running a job

**Re-run all jobs** runs the relay again, so the job routes from the top of your runner order.

**Re-run failed jobs** keeps the relay's earlier answer, so where the job goes depends on the runner it had:

| The job ran on             | A re-run goes to                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| A connected machine        | The same machine if it's free, else another machine that fits the job, else it waits for one          |
| A runner added from GitHub | The same runner, unless it's [skipped for failing setup](#when-a-machine-keeps-failing-jobs-in-setup) |
| GitHub-hosted              | GitHub-hosted, with the same label                                                                    |
| A hosted provider          | The same provider, with the same label, unless it's [skipped](#when-a-provider-stops-picking-up-jobs) |

When the job went back to a runner the Router skips and failed setup there again, the relay runs again once the run finishes, so the job picks another runner. For a relay that routed several jobs, that re-runs all of them, the same as **Re-run all jobs**.

To move a failed job to a different provider yourself, use **Re-run all jobs**.

## Automatic retries

The Router can re-run a job that failed because of its runner rather than its own steps. A job counts when:

- Its runner never started its steps.
- The connected machine running it went offline.
- GitHub lost touch with its runner.
- Its machine ran out of disk. This retry always goes to a different runner first, whatever **Send the retry to** says.

A job whose own steps failed isn't retried, unless [AI](/docs/dashboard/ai) is on and sure the failure is flaky, like a timeout. GitHub only re-runs jobs once the whole run has finished, so the retry starts then. The Router re-runs the relay with it, so the retry routes again.

Turn this on with **Retry jobs when their runner fails** under **Settings** on the Router page. Owners and admins can choose:

- **Send the retry to**: any runner, the same runner first, or a different runner first. When nothing else can take a retry meant for a different runner, it goes back to the one it failed on.
- **Retries per run**: 1 or 2.

A repo can turn retries on or off for itself with [`retry`](/docs/reference/repo-config#retry) in its `relayrunner.yml`. Each retry shows on the Activity page with the reason. Runs with more than one relay aren't retried yet.

## When RelayRunner can't answer

If the GitHub App isn't installed on the repo's owner, or RelayRunner can't be reached, the relay job stays queued until GitHub gives up on it. It doesn't fall back on its own, because only RelayRunner can answer a relay. See [Troubleshooting](/docs/reference/troubleshooting).

## See why a job ran where it did

The dashboard's **Activity** page shows each routed job, the runner it got, and every step that was skipped with the reason. See [Activity and history](/docs/dashboard/activity).

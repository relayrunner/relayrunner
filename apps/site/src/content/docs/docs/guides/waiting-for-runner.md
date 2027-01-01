---
title: Fix "Waiting for a runner to pick up this job" in GitHub Actions
description: Why a GitHub Actions job stays on "Waiting for a runner to pick up this job", how to fix each cause, and how to send it to another runner.
sidebar:
  label: Waiting for a runner
head:
  - tag: title
    content: 'Fix "Waiting for a runner to pick up this job" | RelayRunner'
---

“Waiting for a runner to pick up this job” means GitHub queued the job and a runner hasn't started it yet. In **Actions**, open the run and select the waiting job. Find **Requested labels** above the log. Those labels tell you which pool to check first.

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/waiting-for-runner.md.
Check this run's requested labels, runner group access, approvals and
capacity. Explain what could unblock this run separately from how to
prevent the next one from waiting.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## Why the job is waiting

| What GitHub shows                                                                                        | What to check                                                                                                        |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ubuntu-latest`, `windows-latest`, `macos-latest` or “Job is waiting for a hosted runner to come online” | Check [GitHub Status](https://www.githubstatus.com/) and compare another run on the same hosted image.               |
| `self-hosted` with OS, CPU or custom labels                                                              | Open **Settings → Actions → Runners** in the repository. Look for one machine with all the requested labels.         |
| A provider label such as `depot-ubuntu-24.04`                                                            | Confirm that the provider's app can access this repository and that the account has capacity.                        |
| `relayrunner` on the relay itself                                                                        | Check the [GitHub App installation and allowed actions](/docs/reference/troubleshooting#the-relay-job-stays-queued). |

If the summary says **Review deployments**, check the environment approval first. A protected deployment can wait before it needs a runner.

## Get a self-hosted job moving

- **Offline.** Wake the machine and check the runner service. A matching runner that comes online can pick up the queued job.
- **Active.** Look for a job starting as another finishes. If this happens often and your private repo's tests can run on either runner, [use GitHub-hosted runners when your own are busy](/docs/guides/self-hosted-fallback) for future runs.
- **Idle.** Check the runner group allows this repository and workflow. For an older image, check its runner version.

GitHub [fails a self-hosted job after 24 hours in the queue](https://docs.github.com/en/actions/reference/runners/self-hosted-runners). If you fix the workflow file, start a new run from the corrected commit. [Re-running the old workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) uses its original commit.

## Can I switch runners while the job waits?

[Check the queue and relay decision](/docs/guides/queue-recovery) first. A job already waiting on GitHub-hosted runners stays there. If GitHub regularly reaches capacity, [set a limit or queue threshold](/docs/guides/github-actions-capacity) to send new jobs to another provider.

## 1. Route a self-hosted job through RelayRunner

For a recurring wait in a private repository, [configure a hosted fallback](/docs/guides/self-hosted-fallback). This helps future runs of jobs that can run on either machine. It won't move a job that's already waiting.

Add an existing Linux x64 runner from the **Runners** page, or run `npx relayrunner connect` on an x64 Linux computer. On Apple silicon, the Linux VM has an [Arm64 label](/docs/runners/self-hosted#labels) and won't match this example. Save this example on the default branch and dispatch it from **Actions** to test a Linux x64 pool.

```yaml
on: workflow_dispatch
permissions: {}
jobs:
  relay-test:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      machine: Linux, X64
      github: ubuntu-latest

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps:
      - run: uname -sm
```

See the [Quickstart](/docs/get-started/quickstart) for the full setup.

## 2. Give it somewhere else to go

On the **Router** page, keep **GitHub-hosted** after **Self-hosted** in the [runner order](/docs/concepts/runner-order). When your machines are busy, offline or paused, the relay can choose GitHub. To use a different hosted provider, [name its label on the relay](/docs/reference/relay-inputs#exact-labels) and add it to the runner order.

## What you see when no runner can take the job

If no step fits, the relay fails and names the reason. For example, a job configured without a GitHub fallback might report this error.

> No runner available: no self-hosted machine is online and idle; `github` isn't set on this relay.

The reason you can fix comes first. Look in these places.

- The relay's log and the run's summary page, with a link to the dashboard page that fixes it.
- A failed **RelayRunner: couldn't route** check on the pull request. It turns green once a re-run routes.
- The **Activity** page. **Show why** on a job lists each step that was skipped and why, such as labels that didn't match.

If a runner group blocks RelayRunner's runners, a failed `RelayRunner` check on the commit says what to change.

[Troubleshooting](/docs/reference/troubleshooting) lists each reason and its fix.

## When a job still waits

With no step after **Self-hosted**, a job [waits for a free machine](/docs/concepts/routing#when-every-machine-is-busy) when every one is busy.

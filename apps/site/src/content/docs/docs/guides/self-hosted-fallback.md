---
title: Fall back to GitHub-hosted runners when self-hosted runners are busy or offline
description: GitHub Actions has no built-in fallback for self-hosted runners. Route each job to your own runner when one is free, and to a GitHub-hosted runner when none is.
sidebar:
  label: Self-hosted fallback
head:
  - tag: title
    content: "Fall back to GitHub-hosted runners | RelayRunner"
---

GitHub Actions has no built-in fallback from a self-hosted runner to a GitHub-hosted runner. A job with `runs-on: self-hosted` can wait [up to 24 hours](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) for a matching machine. Writing `runs-on: [self-hosted, ubuntu-latest]` asks for one runner with **both** labels.

## Choose a fallback for the next run

If outages are rare and you start the workflow manually, GitHub's [workflow dispatch inputs](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_dispatchinputs) let you choose the runner yourself. Save this as `.github/workflows/runner-choice.yml` in a trusted private repository on the default branch.

```yaml
name: Runner choice
on:
  workflow_dispatch:
    inputs:
      target:
        description: Where to run the job
        type: choice
        required: true
        default: ubuntu-latest
        options:
          - ubuntu-latest
          - self-hosted
permissions: {}
jobs:
  check:
    runs-on: ${{ inputs.target }}
    steps:
      - run: echo "Runner started"
```

Choose **Actions → Runner choice → Run workflow** and pick a target. The `self-hosted` option accepts any of your self-hosted runners with that label. This workflow starts a separate run. If the previous job is still queued, check that repeating the work is safe.

For automatic fallback on a push, choose the runner before the job starts. Checking the runner list in an earlier script can give a stale answer if another job grabs the slot. The steps below use a relay to make the choice on each run.

## Check that the job can run in both places

Keep jobs that require a private network, signing keys or specialized hardware on approved machines. For portable builds, install the required tools in the workflow and check the operating system and CPU on both targets. The example below uses Linux x64. Jobs that go to GitHub use your plan's minutes or bill at its applicable rate.

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/self-hosted-fallback.md.
Plan automatic hosted fallback for one trusted private test job.
Check both targets, preserve existing dependencies and permissions,
and show how to test with the local runner paused.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## 1. Add your runners

Sign in to the [dashboard](https://app.relayrunner.dev) with GitHub and install the RelayRunner GitHub App. Then pick how to add runners.

- **Runners you already have.** On the **Runners** page, choose **Add runners from GitHub** and pick them. Nothing changes on the runner's machine.
- **A new machine.** For this example, run `npx relayrunner connect` on an x64 Linux computer. Leave it running. On an Apple silicon Mac the Linux VM has the `ARM64` label, so adjust both targets as described below.

A connected computer only runs your own jobs until you run `relayrunner share anyone`.

## 2. Put a relay in front of the job

This workflow tests the selection on pushes to `main`. Change the branch name if yours differs. On a Linux Arm64 machine, pair `machine: Linux, ARM64` with a compatible GitHub-hosted Arm label. Check [image availability](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) for your plan first.

```yaml
on:
  push:
    branches: [main]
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

`machine` lists the labels your runner must have. `github` is the GitHub-hosted label to fall back to.

For an existing `ubuntu-latest` job, [`npx relayrunner init`](/docs/get-started/move-over) generates `os: linux`, which allows other Linux providers and architectures on your machines. To restrict it to the two targets above, replace the generated sizing inputs with just `machine: Linux, X64` and `github: ubuntu-latest`. For a job on `runs-on: self-hosted`, add the relay by hand.

## 3. Set the runner order

On the **Router** page, keep this order. It's the default for a new workspace.

1. **Self-hosted**
2. **GitHub-hosted**

Each job uses the first step that can take it now. See [Runner order](/docs/concepts/runner-order).

## What happens

- **A runner is free.** The job runs on it.
- **Every runner is busy, offline or paused.** The job goes to GitHub straight away.
- **A runner goes offline while it runs a job.** That job fails, the same as on any self-hosted runner. Turn on [automatic retries](/docs/concepts/routing#automatic-retries) and the Router re-runs it, so it routes again.

To take a machine out of use without cutting off a running job, [pause it](/docs/runners/self-hosted#pause) first.

## Fall back to a hosted provider instead

To try a hosted provider in place of GitHub, put it after **Self-hosted** in the runner order and replace `github: ubuntu-latest` with a provider label such as `depot: depot-ubuntu-24.04`. See [Hosted providers](/docs/runners/hosted).

## See where a job ran

For the GitHub fallback example, run the test once with a free Linux x64 machine. After it finishes, pause the machine, then push another commit. If that was your only eligible machine, **Activity** should show the first job on it and the second on GitHub. Both jobs should print `Linux x86_64`. Resume the machine after the test. See [How routing works](/docs/concepts/routing).

Jobs from public repos never run on your own runners.

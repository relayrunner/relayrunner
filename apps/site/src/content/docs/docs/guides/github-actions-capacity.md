---
title: Fall back to another runner when GitHub Actions is at capacity
description: Set a job limit or a queue wait threshold on GitHub-hosted runners and test automatic overflow to a second provider.
sidebar:
  label: GitHub Actions capacity
head:
  - tag: title
    content: GitHub Actions capacity and fallback | RelayRunner
---

To keep using GitHub-hosted runners up to your plan's concurrency limit, put GitHub first in your runner order and set **Limit running jobs**. To respond to a backlog even below that limit, use **Skip when jobs wait**. Both settings affect new routing decisions. [Jobs already waiting on GitHub-hosted runners keep their place](/docs/guides/queue-recovery).

First open the run in **Actions**. If a workflow concurrency group, required approval or upstream job blocks it, changing runners won't release it. Check the [requested labels and queue](/docs/guides/waiting-for-runner) before paying for extra capacity.

## Give one job two destinations

Install the RelayRunner GitHub App and give the [Blacksmith app](/integrations/blacksmith) access to a test repository. Check pricing first. Each provider bills the jobs it runs. Save this manual workflow on the default branch as `.github/workflows/overflow.yml`. It prints the platform and holds a slot briefly so two runs can overlap.

```yaml
name: Test runner overflow
on: workflow_dispatch
permissions: {}
jobs:
  relay:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      github: ubuntu-latest
      blacksmith: blacksmith-4vcpu-ubuntu-2404
  probe:
    needs: relay
    runs-on: ${{ needs.relay.outputs.runner }}
    steps:
      - run: uname -sm && sleep 60
```

The relay lists allowed labels. Your [runner order](/docs/concepts/runner-order) decides which to try first. You can also use a [trusted self-hosted runner](/docs/guides/self-hosted-fallback) for a private repository if the job can run safely there.

## Test a concurrency limit

1. Record the current order. Add a [router config](/docs/concepts/runner-order#router-configs) for the test and set `router` to its name on the relay in an idle test repository. Put **GitHub-hosted** first and **Blacksmith** second. Confirm both labels work with a [provider trial](/docs/guides/multiple-providers).
2. On **Router**, open **⋯** on GitHub-hosted, choose **Limit running jobs**, enter **1 job** and save. The count includes queued and running jobs across connected repositories on the same GitHub account. Check for other work that could already fill the slot.
3. Dispatch the workflow. While the first probe runs on GitHub, dispatch it again. In **Activity**, open **Show why** on the second probe. Expect the GitHub limit to explain why Blacksmith took it. If Blacksmith was unavailable, the job can still wait on GitHub.
4. After both finish, dispatch again. With the slot free, GitHub should take the third probe. Restore the previous order and limits and remove the trial workflow.

For regular use, choose a limit that leaves room for work outside the Router's view. Check [how macOS, larger runners and matrix legs count](/docs/concepts/runner-order#limit-running-jobs). A low limit can increase spending on the second provider.

## Respond to long waits below the limit

On the GitHub-hosted step, set **Skip when jobs wait** to **10 minutes** and save. You have to enable this rule. If three jobs in runs with a relay have waited 12, 11 and 8 minutes, the next job can still go to GitHub. Once all three exceed 10 minutes, new jobs try the fallback. Each job stops counting one hour after it crosses the threshold. When fewer than three count, new jobs can go back to GitHub even during a long outage.

This rule uses [observed waits](/docs/concepts/runner-order#skip-a-step-when-jobs-wait). It can't tell you whether GitHub has a regional outage. If you already know you want to avoid GitHub, move the other provider first and verify a fresh run.

---
title: How to use multiple GitHub Actions runner providers
description: Try a second hosted runner on one job, compare its cost and speed, and send new work elsewhere when your first provider backs up.
sidebar:
  label: Switch hosted providers
head:
  - tag: title
    content: "Use multiple GitHub Actions runner providers | RelayRunner"
---

To try another runner once, change one job's `runs-on` on a test branch. To switch repeatedly without another commit, give a RelayRunner relay the allowed labels and set the order on the Router page. You can do this without connecting a personal machine.

## Pick one portable job

Start with a Linux test that has no deployment credentials, private network dependency or provider-specific cache requirement. Check the runner image, CPU architecture, service containers and available disk. A label list in `runs-on` requires one runner matching every label. It doesn't give GitHub a list of alternatives.

```text
Use https://relayrunner.dev/docs/guides/multiple-providers.md to review
this repo for a hosted runner trial. Pick one portable job. List required
tools, permissions, cache assumptions and eligible labels. Show a proposed
diff and rollback plan. Don't change workflows, provider settings or billing.
```

## Test the two labels

Install the RelayRunner GitHub App and make sure the provider can already run jobs for the repository. This example assumes your own Blacksmith account with its GitHub App installed. Check [setup and prices](/integrations/blacksmith) before starting a paid run.

Save this workflow on the default branch as `.github/workflows/runner-trial.yml` after review. It only prints the operating system and CPU architecture.

```yaml
name: Runner trial
on: workflow_dispatch
permissions: {}
jobs:
  choose:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      blacksmith: blacksmith-4vcpu-ubuntu-2404
      github: ubuntu-latest
  probe:
    needs: choose
    runs-on: ${{ needs.choose.outputs.runner }}
    steps:
      - run: uname -sm
```

In the [runner order](/docs/concepts/runner-order), put Blacksmith first and GitHub-hosted second. Prefer a [router config](/docs/concepts/runner-order#router-configs) for this trial, with `router` set to its name on the relay. Record the previous order and check which other jobs it affects. Dispatch the workflow and look up the decision in **Activity**. Both targets print `Linux x86_64`, so the command alone can't identify the provider.

Reverse the order and dispatch a fresh run. Verify GitHub took the second job. Restore the previous order after the test. If either label failed, check repository access and the provider installation before routing real work.

## Decide when to switch

- **A known capacity limit.** Set a [running limit](/docs/concepts/runner-order#limit-running-jobs) to send new work to the next eligible step once the first fills up.
- **An intermittent backlog.** Set [Skip when jobs wait](/docs/concepts/runner-order#skip-a-step-when-jobs-wait). Three qualifying jobs have to exceed the wait you set. New jobs can then bypass the step. Jobs already queued stay in place.
- **A monthly budget.** Set a [spend limit](/docs/concepts/runner-order#spend-limits) and check what the next step bills. An uncapped fallback can still cost money.

Changing the order won't move a running job or repair a failing assertion.

## Compare the actual workflow

Keep the test job's name, dependencies and steps. Add the relay to its existing `needs` and change only the runner selection. Compare repeated runs of the same revision, separating warm and cold caches. Look at queue time, duration, failures and billed units on each provider. At twice the price per minute a runner must use fewer than half as many billed minutes to lower the compute cost before credits and fees.

To undo the trial, restore the old label and dependencies, remove the unused relay and delete the probe workflow. Restore any Router settings you changed and verify a new run before disconnecting a provider.

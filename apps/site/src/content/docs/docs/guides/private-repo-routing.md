---
title: Route jobs in private repositories safely
description: Choose trusted runner labels, limit the relay's permissions, and keep required checks running when a relay fails in a private repository.
sidebar:
  label: Private repositories
---

Jobs in private repositories often use secrets or the repository token. This guide shows how to limit which providers can take those jobs and how to give required checks a GitHub-hosted fallback.

## 1. Name the providers you trust

Give the relay an exact label for each provider the job may use, such as `blacksmith: blacksmith-2vcpu-ubuntu-2404` and `github: ubuntu-latest`. Leave out `os`, `arch` and `cpus`. A size such as `cpus: 2` lets any provider in your runner order take the job, even when you also name labels. See [relay.yml inputs](/docs/reference/relay-inputs#exact-labels).

Install Blacksmith's GitHub App for the repo, and put **Blacksmith** before **GitHub-hosted** in your [runner order](/docs/concepts/runner-order). Only use a provider you trust with the checking job's code and credentials.

If a provider you named doesn't pick up the checking job, the Router claims that job on the provider's label, ends it with the reason and routes it again. When it claims the job, it receives the checking job's token and any secrets the job uses, so install the provider's App on the repo before you route to it.

## 2. Limit what the relay receives

Give the relay job `permissions: {}` and pass it no secrets. The relay needs no repository token scopes. Give the checking job only the permissions and secrets its steps need.

The Router answers the relay job by claiming it like a runner, so it receives what any runner receives for that job: the event payload, the job's `GITHUB_TOKEN` and its Actions runtime token. It uses the runtime token to report the relay's answer and its log. It doesn't use the relay's `GITHUB_TOKEN`, keeps both tokens in memory only while it answers the job, and doesn't use the Actions cache.

The runtime token can still reach the cache. On a pull request it can read caches from the pull request's branch, the base branch and the default branch, and it can save caches that later runs of that pull request restore. See GitHub's [cache access restrictions](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache). To keep any cache the token could have written out of your checks, run the relay only on pull requests and don't restore caches in the jobs it routes, including caches that setup actions restore.

## 3. Keep the required check running

Save this example as `.github/workflows/ci.yml`. It checks a Node.js project with a `package-lock.json` and an `npm test` script. Replace the install and test steps with your own commands.

```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:

permissions: {}

jobs:
  relay:
    if: ${{ github.event_name == 'pull_request' && !github.event.pull_request.draft && vars.RUNNER_OVERRIDE != 'ubuntu-latest' }}
    permissions: {}
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      blacksmith: blacksmith-2vcpu-ubuntu-2404
      github: ubuntu-latest

  check:
    needs: relay
    if: ${{ !cancelled() }}
    runs-on: ${{ (vars.RUNNER_OVERRIDE != 'ubuntu-latest' && needs.relay.outputs.runner == 'blacksmith-2vcpu-ubuntu-2404' && needs.relay.outputs.runner) || 'ubuntu-latest' }}
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
          package-manager-cache: false
      - run: npm ci
      - run: npm test
```

The `runs-on` expression accepts the expected Blacksmith label and falls back to `ubuntu-latest` for any other answer, including an empty output. Draft pull requests and manual runs skip the relay, and the check runs on `ubuntu-latest`. To trust another provider, add its label to the relay's inputs and to this expression.

The check's `if` includes `!cancelled()` and doesn't read `needs.relay`, so GitHub runs it even when the relay fails or is skipped. Make `check` your required check. GitHub [reports a skipped job as successful](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions), so skipping a required check could let a pull request merge without running its checks.

A failed relay still shows as a failed check on the pull request, even though `check` ran. Don't make the relay a required check.

## 4. Bypass the relay during an outage

Set the repository Actions variable `RUNNER_OVERRIDE` to `ubuntu-latest` to skip the relay and run the check on GitHub. The expressions accept only that override value; other values don't change routing. Clear the variable to resume routing.

If a run is already waiting for the relay, cancel it, then choose **Re-run all jobs** right away. Changing the variable doesn't unblock an existing run, and until the new run reports, the cancelled run's `check` may show as skipped, which counts as passing.

Keep scheduled or business-critical automation on a fixed `runs-on: ubuntu-latest` label without a relay dependency. If the Router stops answering, the relay waits in GitHub's queue and jobs that need it wait too. GitHub can leave a self-hosted job queued for up to 24 hours. The fallback expression only helps once the relay has ended. See [Waiting for a runner](/docs/guides/waiting-for-runner) and [If the relay gets no answer](/docs/concepts/routing#when-relayrunner-cant-answer).

---
title: How it works with GitHub Actions
description: What changes in your GitHub Actions workflows, what stays the same, and which jobs you can route.
sidebar:
  label: GitHub Actions
---

Every routed job still runs on GitHub Actions. The only thing that changes is which runner picks it up.

## What changes

Each job you route gets a relay job in front of it, and its `runs-on` reads the relay's answer. Here's a complete workflow with `test` routed and `lint` left as it was:

```yaml title=".github/workflows/ci.yml" {9-13,16-17}
name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  # Picks a runner for the test job from your runner order.
  relay-test:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      os: linux

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test

  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm run lint
```

`npx relayrunner init` makes this change for you. See [Move your workflows over](/docs/get-started/move-over).

## What stays the same

- Your workflow files, the events that start them, and your steps.
- Check names, so required checks and branch protection keep working.
- Logs, artifacts and re-runs, which all stay in GitHub.
- Secrets, which go from GitHub straight to the runner.

## Runner sizes

A routed job's size isn't in the workflow file. Pick it on the Router page, such as 4 vCPU instead of 2, and the next run uses that size on whichever provider takes the job. See [Auto sizes](/docs/reference/relay-inputs#auto-sizes).

## Minutes

The relay job finishes in about a second without a runner, so it uses no minutes. Jobs on your own machines don't use GitHub minutes either. Jobs that go to GitHub-hosted runners use your included minutes as usual. See [Spend controls](/docs/guides/spend-controls).

## Matrix jobs

Use `count` to route each matrix leg separately on hosted providers. To run a matrix on your own runners, put their labels directly in `runs-on` without a relay. See [Matrix jobs](/docs/reference/relay-inputs#matrix-jobs) for which setup to use.

## Windows jobs

Use a [hosted Windows label](/docs/reference/relay-inputs) or request `os: windows`. The machine agent for connecting your own computer requires macOS or Linux.

## What you can't route yet

- **Calls to reusable workflows.** The called workflow sets `runs-on`. To route a job inside it, change that workflow where it selects the runner.
- **GitHub Enterprise Server.**
- **Public repos on your machines.** Public repos can still route between hosted providers.

## Next

- [Quickstart](/docs/get-started/quickstart): connect a machine and route your first job.
- [How routing works](/docs/concepts/routing): how the relay picks a runner.

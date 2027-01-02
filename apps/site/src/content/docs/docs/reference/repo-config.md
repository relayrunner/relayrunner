---
title: Repo config
description: The relayrunner.yml file, which sets a repo's checks, retries, pull request comments and job types.
---

`relayrunner.yml` turns on [optimized checks](/docs/concepts/optimized-checks) for every pull request in a repo, with no workflow. Put it at `.github/relayrunner.yml` or the repo root.

Checks read it from the default branch, so a pull request can't change the checks it gets. Edits apply as soon as they reach the default branch. A newly added file can take up to 10 minutes to apply.

```yaml
checks:
  pr-title: true
  pr-description: true
  lint: [oxlint, typos]
```

## `checks.pr-title`

`true` posts a **PR title** check on each pull request that passes when the title is a Conventional Commit. To narrow the allowed types:

```yaml
checks:
  pr-title:
    types: [feat, fix, docs, chore]
```

By default, all the usual Conventional Commit types are allowed.

## `checks.pr-description`

`true` posts a **PR description** check on each pull request that fails when the description is empty. HTML comments don't count, so a PR template left as is still fails. To ask for more than a line:

```yaml
checks:
  pr-description:
    min-length: 50 # characters
```

The PR title and description checks are open to every repo, public ones included. They run from the pull request alone and never read your code.

## `checks.lint`

A list of linters to run on each pull request: any of `oxlint`, `oxfmt`, `ruff`, `actionlint`, `zizmor`, `shellcheck` and `typos`. To count only some files:

```yaml
checks:
  lint:
    tools: [oxlint]
    paths: ["apps/**"]
```

Each tool gets a `Lint / <tool>` check run. Lint needs the RelayRunner Checks GitHub App and is in preview.

## `retry`

Turns [automatic retries](/docs/concepts/routing#automatic-retries) on or off for the repo, whatever the workspace sets. `true` uses the workspace's choices, `false` turns retries off here, and you can set either choice:

```yaml
retry:
  runner: other # any, same or other
  max: 2 # retries per run, 1 or 2
```

## `comments.failing-tests`

When a run on a pull request (including one from a fork) fails a test, the RelayRunner GitHub App posts one comment that lists each failing test with a link to its job's log. Later runs edit the same comment: new failures are added, fixed tests are struck through, and once every test passes it says so and folds away as outdated (it opens again if a test fails later). Pull requests whose tests pass never get one, and if you delete the comment, it isn't posted again on that pull request.

Test names come from your test reporter's annotations, or from the log for Vitest, Jest, pytest, Go, Cargo and RSpec. The comment is on by default.

For other runners, such as Maven, Gradle, .NET or PHPUnit, upload their JUnit XML reports as an artifact with `junit`, `surefire`, `test-results` or `test-report` in its name. Keep the step running when tests fail:

```yaml
- uses: actions/upload-artifact@v4
  if: ${{ !cancelled() }}
  with:
    name: junit-${{ github.job }}
    path: "**/target/surefire-reports/*.xml"
```

RelayRunner reads them when neither the annotations nor the logs of a failed run name a test: up to 5 such artifacts of 5 MB each. Give each matrix job's artifact its own name, as GitHub requires. To turn the comment off:

```yaml
comments:
  failing-tests: false
```

## `job-types`

Sets the [type](/docs/dashboard/job-types) of the repo's jobs on Performance › Job types, by job name. A type is one of `test`, `build`, `lint`, `e2e`, `deploy` and `other`, or any other name for a custom type. `*` matches any text:

```yaml
job-types:
  plan: plan
  "deploy-*": deploy
```

The dashboard reads this every few hours, and it wins over a type picked in the dashboard.

## Mistakes

The file is checked strictly. An unknown key or a bad value fails the check with the reason, instead of being ignored.

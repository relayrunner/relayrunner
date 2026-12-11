---
title: Job types
description: The job types the dashboard sorts jobs into, and how to set a job's type yourself.
---

Every job gets a type that says what it does, so [Performance › Job types](/docs/dashboard/performance#job-types) can show where your CI time goes.

## Built-in types

| Type       | ID       | What counts                                                                                                          |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| Tests      | `test`   | Unit and integration tests.                                                                                          |
| Build      | `build`  | Compiling, bundling or packaging code, and building container or machine images, without shipping them.              |
| Lint       | `lint`   | Static checks that don't run the code: lint, format, type checks, and security, secret, dependency and config scans. |
| End-to-end | `e2e`    | Running the app and driving it from outside: end-to-end, browser, smoke and visual tests.                            |
| Deploy     | `deploy` | Shipping something: deploys, package publishes, releases, app store uploads, infrastructure applies and rollouts.    |
| Other      | `other`  | Everything else, such as labeling, notifications, bots, triage, reports and cleanup.                                 |
| Not sorted |          | Jobs without a type yet, or ones the AI model wasn't sure about.                                                     |

## How a job gets its type

The first of these that gives a type wins:

1. **Your repo's `relayrunner.yml`**, when its `job-types` map names the job.
2. **The dashboard**, when someone picked a type for the job.
3. **The job's name**, when it says what the job does, like `lint`, `e2e shard 2/4`, `terraform apply` or `ansible-lint`. A name that says two kinds of work, like `lint + test`, is left to AI.
4. **The [AI model](/docs/dashboard/ai)**, which reads the job's name, steps, workflow and runner labels every hour while AI is on.

## Set a job's type

### In the dashboard

On **Performance › Job types**, open a type, hover a job and click the pencil next to its name. Pick a type, or type a new name to make a custom one. **Go back to the name or AI** clears your pick. Owners, admins and anyone who can push to the job's repo can change it, and each change shows in [Activity](/docs/dashboard/activity).

### In relayrunner.yml

Add a `job-types` map to the repo's [`relayrunner.yml`](/docs/reference/repo-config#job-types), from job names to types:

```yaml
job-types:
  plan: plan # a custom type
  "smoke-*": e2e # * matches any text
  check-drift: other
```

The names match a job's `name` (or its ID when it has no name), without case, in every workflow of the repo, and a matrix job's legs all match its name. An exact name beats a pattern, and a longer pattern beats a shorter one. The dashboard reads the file from the default branch every few hours, for the 50 repos with the most jobs that week. A type set in the file wins over one picked in the dashboard.

## Custom types

A type that isn't one of the IDs above is a custom type, such as `plan` or `migrations`. It gets its own row and color on Job types. Where a feature needs one of the built-in types, such as sorting a job's steps into setup and work, a custom type counts as `other`.

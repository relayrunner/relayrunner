---
title: Stop coding agents from backing up your GitHub Actions queue
description: When coding agents push all day and GitHub Actions jobs queue up, run CI on your own machines first and send the rest to hosted runners.
sidebar:
  label: Agent CI surges
head:
  - tag: title
    content: "Stop coding agents backing up GitHub Actions | RelayRunner"
---

Coding agents open pull requests all day, and each push runs CI. A month's included minutes can go in a few days, a single self-hosted machine turns into a queue, and paying for fast hosted runners for every push adds up quickly.

This guide uses every machine you have first, and sends only the overflow to a hosted provider.

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/agent-surge.md.
Compare recent pushes, cancellations, queue time and runtime. Separate
redundant checks from useful parallel work. Show which jobs could use
extra capacity without expanding who can run code on a machine.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## 1. Connect what you have

Start with a trusted private repository and one personal machine. Run `relayrunner connect` and [route a portable test job](/docs/get-started/quickstart). Keep deployment credentials on approved runners. Public repositories can use hosted providers only.

A bot's jobs need a machine shared with **anyone**. Leave a personal laptop private and keep those jobs hosted unless you've reviewed [who can run code](/docs/guides/private-repo-routing) on a dedicated machine. An agent pushing under your own account can still trigger your personal runner.

## 2. Burst to hosted runners

Set the runner order so the overflow goes to a provider instead of waiting:

1. **Self-hosted**
2. **Blacksmith** (optional, if you want faster hosted runners)
3. **GitHub-hosted**

When every machine is busy, the next job goes to the next step straight away, instead of queueing behind the others.

## 3. Cap the hosted spend

Set [spend controls](/docs/guides/spend-controls) on each paid step. Usage can lag, so use provider budgets to enforce a hard limit. When the only remaining machines are busy, a job can wait for a slot. Check **Activity** before retrying.

## 4. Take the cheap jobs off runners

PR title checks and lint don't need a machine at all. Make them [optimized checks](/docs/concepts/optimized-checks) so they never wait for a runner or bill a minute.

## Watch it

The **Performance** page shows how long each job takes on each runner and how long it waited for one. If waits grow, connect another machine or move a step up.

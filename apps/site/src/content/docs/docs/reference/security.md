---
title: Security
description: What RelayRunner can and can't do with your code and machines.
---

## What runs on your machine

A routed job runs in `actions/runner`, GitHub's official runner. The runner talks to GitHub directly for the job's code, secrets and logs. None of it passes through RelayRunner.

## Isolated jobs

On a Mac with Apple silicon, each job runs in its own Linux VM. On Linux, after `relayrunner sandbox setup`, each job runs in its own [gVisor](https://gvisor.dev) sandbox, which handles the job's system calls itself so the job never talks to the machine's kernel directly. In the VM or sandbox, a job:

- Sees none of your files, and not the machine's token.
- Starts clean, apart from its repo's tool caches and Docker images. Nothing else an earlier job left behind is there, and the VM is deleted when the job ends. Only jobs from the repo's default branch can save to its caches. Other jobs, such as pull requests, read them, or a copy of them, and anything they change goes away with the VM or sandbox. See [Tool caches](/docs/runners/self-hosted#tool-caches).
- Can't reach other jobs running on the machine at the same time. Each job slot has its own network.
- Reaches the internet, but not the machine or your local network. `--local-network` turns this off. A job that sets out to remove this block can, through Docker. Run `relayrunner firewall on` once to add a firewall on the machine that no job can remove. On Linux, `sandbox setup` adds it for you.

On a Mac this needs Apple's container tool, and on Linux it needs Docker and `relayrunner sandbox setup`. Until then, jobs run on the machine itself, and `connect` says so when it starts. See [Isolated jobs on a Mac](/docs/runners/self-hosted#isolated-jobs-on-a-mac) and [Isolated jobs on Linux](/docs/runners/self-hosted#isolated-jobs-on-linux).

## Jobs on the machine itself

On Intel Macs, on Linux without the sandbox, with `--no-isolated`, and for macOS jobs with `--macos`, a job runs on the machine as the user who started `relayrunner connect`. It isn't sandboxed. Like any self-hosted runner, it can read and write what that user can, including files in your home folder. So:

- Route jobs only from repos you trust to run on that machine.
- For a shared or always-on machine, run `connect` as a separate user.
- Keep deploy jobs, which carry production secrets, off machines unless you mean to. `init` skips them for this reason.

## One job per runner

Each job gets a fresh runner registered for that job alone, and removed when it ends. There's no long-lived runner registration to steal. The terminal shows which repo each job comes from.

## Public repositories

Machines never take a public repo's jobs. Anyone can open a pull request to a public repo, and that would let them run code on your machine. Public repos can still use relays to choose between hosted providers.

## Who can send jobs to a machine

- **Only me** (the default, a personal runner): only jobs you started. A teammate's re-run of your run counts too: it runs the same commit and workflow you started.
- **Anyone** (a shared runner): any job in the workspace, from a repo the machine's owner can open on GitHub. Sharing never gives a machine code its owner couldn't already see.

## Machine tokens

Each machine signs in with its own token, which changes every time `connect` comes online. If someone else signs in with it, the person who approved the machine gets an email.

Removing a machine in the dashboard revokes its token straight away and stops the jobs it's running. If another computer signs in with the machine's token, the jobs on the first one stop too.

## The CLI's agent sign-in

`relayrunner order`, `relayrunner alerts` and `relayrunner jobs --workspace` sign in as an agent, apart from the machine's token. The CLI keeps that sign-in in `~/.relayrunner/agent.json`, readable only by you. It reads the workspaces you picked, and changes settings only while **Allow changes** is on for it in Settings › Agents. Every change it makes is in Activity, and disconnecting it there ends the sign-in.

A job that runs on the machine itself can read that file too. On an Intel Mac, or a Linux machine without the sandbox, signing in says so. On a runner like that, leave Allow changes off, or sign in from another computer.

## The GitHub App

The App can't read your code, apart from `relayrunner.yml`. From a run's artifacts, it reads only [test reports](/docs/reference/repo-config#commentsfailing-tests), to name failed tests on a pull request. It reads a job's log only to show you why a failed job failed, or to send it to your own endpoint or bucket when you turn on [job logs](/docs/dashboard/telemetry#job-logs) or a [log archive](/docs/dashboard/telemetry#log-archive), and never stores it. See [GitHub App](/docs/reference/github-app) for every permission and why.

## Relay jobs

RelayRunner answers a relay job the way a runner would, so GitHub hands it that job's `GITHUB_TOKEN`. From relay.yml 1.2.1, which `@v1` follows, the relay job sets `permissions: {}` and `cache-mode: none`: its token has no scopes and can't read or write your Actions cache. RelayRunner uses only the job's runtime token, to report the pick and the job's log.

When a hosted provider never picks up a job routed to it, RelayRunner claims that job on the provider's label and fails it with the reason, so the relay can pick again. GitHub sends a claimed job its secrets and token, so RelayRunner receives them for that job. It doesn't run the job's steps, and doesn't store the secrets or token.

## Report a vulnerability

Email [security@relayrunner.dev](mailto:security@relayrunner.dev).

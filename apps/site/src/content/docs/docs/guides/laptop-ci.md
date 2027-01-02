---
title: Use your laptop as a GitHub Actions runner
description: For a solo developer who finds GitHub-hosted runners slow or costly. Run GitHub Actions jobs on your laptop while you work, and on GitHub when it's closed.
sidebar:
  label: Laptop CI
---

For a trusted private repository, you can run a GitHub Actions job on your laptop while it's available and use GitHub when it's closed. GitHub still triggers the workflow and records its checks. To test uncommitted code offline, run the test command directly instead.

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/laptop-ci.md.
Check whether this private repo has a test that can run on my laptop.
Compare its OS, CPU, container and tool requirements with the laptop.
Show how to keep a compatible hosted fallback when I close the lid.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## 1. Connect the laptop

```sh
npx relayrunner connect
```

Sign up and install the GitHub App when it asks. Leave `connect` running in a terminal tab, or use [RelayRunner for Mac](/docs/get-started/mac-app) to keep a Mac online from the menu bar.

## 2. Route your jobs

In your repo's checkout:

```sh
npx relayrunner init
```

Pick the jobs to route, then commit and push.

## 3. Check the runner order

On the dashboard's **Router** page, a new workspace starts with:

1. Self-hosted
2. GitHub-hosted

That's what you want: the laptop when it's free, GitHub otherwise.

## What happens day to day

- **While you work**, jobs you push run on the laptop. The `connect` terminal shows each one.
- **When the laptop is busy** with as many jobs as it runs at once, the next one goes to GitHub, so a long test run never blocks a quick lint.
- **If you step away** during a job, a Mac with its lid open stays awake until the job ends. The screen can still turn off.
- **When the lid closes** or you stop `connect`, jobs go to GitHub, with nothing to change.
- **A job running at that moment** stops with the laptop. Use **Re-run all jobs** to send it to GitHub, or **Re-run failed jobs** to run it on the laptop again once it's back. With [automatic retries](/docs/concepts/routing#automatic-retries) on, the Router re-runs it for you.

To keep the laptop free for a while, without going offline, press `p` in the `connect` terminal or run `relayrunner pause`.

## Keep it to your own jobs

A new machine only runs jobs you started, so a teammate's push or a bot never lands on your laptop. Leave it that way for a personal machine. See [Personal runners](/docs/runners/self-hosted#who-can-run-jobs-on-it).

## Linux jobs on a Mac

On a Mac with Apple silicon, each job runs in its own Linux VM, so Linux tools run away from your personal files. Check that your binaries and container images support ARM64. If they need x64, keep the job on compatible runners. See [Isolated jobs on a Mac](/docs/runners/self-hosted#isolated-jobs-on-a-mac).

On an Intel Mac, jobs run on macOS. Most Node, Python, Go or Rust jobs run fine there. Jobs that install Linux packages with `apt`, or use `services:` or `container:`, need Linux or Docker. `init` warns about these. Give them `machine: Linux` instead, or leave them on GitHub.

---
title: Run macOS and iOS builds for GitHub Actions on your own Mac
description: macOS minutes on GitHub Actions cost about ten times Linux minutes. Run Xcode and iOS builds on a Mac you own, and on a hosted Mac when yours is busy or asleep.
sidebar:
  label: macOS builds
head:
  - tag: title
    content: "Run macOS and iOS builds on your own Mac | RelayRunner"
---

macOS minutes on GitHub cost about ten times Linux minutes, so iOS and Mac builds are often most of a CI bill. A Mac mini or MacBook can run compatible jobs from trusted private repositories without consuming GitHub-hosted minutes.

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/mac-builds.md.
Find an unsigned simulator test that could run on my Mac mini. Compare
Xcode, SDK, simulator runtime and architecture with the hosted Mac.
Leave signing, keychain access and deployment jobs out of the trial.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## 1. Connect the Mac

On the Mac:

```sh
npx relayrunner connect --macos
```

`--macos` matters on a Mac with Apple silicon, which otherwise runs its jobs in Linux VMs. With it, macOS jobs run on the Mac itself, where Xcode is, and Linux jobs still run in VMs.

Leave it running. A Mac mini that stays on makes a good dedicated runner. `connect` keeps the Mac awake only while a job runs, so set it to not sleep in System Settings if it should take new jobs at any time.

## 2. Route the macOS jobs

```sh
npx relayrunner init
```

`init` gives each `macos-*` job a relay like this:

```yaml
relay-build:
  uses: relayrunner/actions/.github/workflows/relay.yml@v1
  with:
    os: macos
```

`os: macos` means only Macs take it: yours when it's free, a hosted Mac otherwise. Add `arch: arm64` to require Apple silicon.

## 3. Set the order

Keep **Self-hosted** above **GitHub-hosted** on the Router page. The Mac takes the job when it's free, and a hosted Mac takes it otherwise.

## Things to check

- **Xcode.** The job uses whatever Xcode is installed on the Mac. Select a version in the job, such as with `xcode-select`, rather than relying on the default.
- **Signing.** Keychains and certificates on the Mac are visible to the job. Route signing and release jobs only to a Mac you trust, or keep them on GitHub.
- **Simulators** and caches persist on the Mac between jobs, which makes later runs faster. Clean them up now and then.
- **Several Macs.** Connect each one. Each job goes to an idle one.

## A Mac you don't own

A leased or cloud Mac works the same way: run `relayrunner connect` on it.

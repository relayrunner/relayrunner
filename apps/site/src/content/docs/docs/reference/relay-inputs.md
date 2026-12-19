---
title: relay.yml inputs
description: Every input and output of the relay, a reusable GitHub Actions workflow.
---

The relay is a reusable workflow in [relayrunner/actions](https://github.com/relayrunner/actions). Add one in front of each job you want routed.

```yaml
jobs:
  relay-test:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      os: linux
      cpus: 4

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
```

## What the job needs

Say what the job needs, and every provider in your runner order can take it. Each hosted provider gets its smallest runner that fits, and a machine fits when it has the OS and enough cores.

| Input  | Default             | What it is                                                                                                                                                       |
| ------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `os`   | `linux`             | `linux`, `macos` or `windows`.                                                                                                                                   |
| `arch` | the OS's usual arch | `x64` or `arm64`. Left out, hosted providers use x64 for Linux and Windows and Apple silicon for macOS, and your machines fit whatever their arch.               |
| `cpus` | the Router page     | The fewest CPUs the job needs. Left out, the job uses the size you pick for it on the Router page (see [Auto sizes](#auto-sizes)), and machines fit at any size. |

```yaml
with:
  os: macos
  cpus: 6
```

- **A provider with nothing that fits is skipped**, such as one with no macOS runners, or GitHub-hosted for a job that needs more than its standard runners. The Activity page says why.
- **GitHub-hosted counts its standard runners only:** 2 vCPU on private repos and 4 on public ones for Linux, Arm, Windows and Windows Arm (`windows-11-arm`), 3 for macOS and 4 for Intel macOS (`macos-15-intel`). Name a larger runner's label in `github` to use it.
- **A machine running jobs in a VM** fits when the VM's size meets `cpus`.
- **Shape inputs need relay.yml 1.0.0 or later**, which `@v1` follows.

## Exact labels

To use a specific runner, name its label in the provider's input.

- **With `os`, `arch` or `cpus` set**, that provider uses your label as written, and the other providers are still sized for the job.
- **Without them**, only the providers you name can take the job, even if others are in your runner order.

Any input can say `auto` instead of a label. The Router then picks that provider's label for the job's size, which you set on the dashboard's Router page. See [Auto sizes](#auto-sizes).

| Input        | Default | What it is                                                                                                                                                                                                   |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `machine`    | none    | Comma-separated labels a self-hosted machine must have, all of them. `self-hosted` accepts any machine. Narrow it with `macOS`, `Linux`, `ARM64` or `X64`, such as `macOS, ARM64`. Ignored for public repos. |
| `github`     | none    | One GitHub-hosted label, such as `ubuntu-latest` or `macos-latest`.                                                                                                                                          |
| `blacksmith` | none    | One Blacksmith label, such as `blacksmith-4vcpu-ubuntu-2404`.                                                                                                                                                |
| `depot`      | none    | One Depot label, such as `depot-ubuntu-24.04`.                                                                                                                                                               |
| `namespace`  | none    | One Namespace label, such as `namespace-profile-default`.                                                                                                                                                    |
| `warpbuild`  | none    | One WarpBuild label, such as `warp-ubuntu-latest-x64-2x`.                                                                                                                                                    |
| `ubicloud`   | none    | One Ubicloud label, such as `ubicloud-standard-2`.                                                                                                                                                           |
| `boat`       | none    | One Boat label, such as `boat` or `boat-large`.                                                                                                                                                              |
| `starsling`  | none    | One StarSling label, such as `starsling-ubuntu-24.04-2`. Organizations' repos only.                                                                                                                          |
| `monkci`     | none    | One Monk CI label, such as `monkci-ubuntu-24.04-2`. Organizations' repos only.                                                                                                                               |
| `runloft`    | none    | One Runloft label, such as `runloft-ubuntu-24.04`.                                                                                                                                                           |
| `latchkey`   | none    | One Latchkey label, such as `latchkey-small`. Organizations' repos only.                                                                                                                                     |
| `berrybox`   | none    | One BerryBox label, such as `berrybox-2vcpu-ubuntu-2404`. Organizations' private repos only.                                                                                                                 |
| `celesto`    | none    | One Celesto label, such as `celesto-standard`.                                                                                                                                                               |
| `instabox`   | none    | One InstaBox label, such as `instabox-medium` or `instabox-macos`.                                                                                                                                           |
| `lizard`     | none    | One Lizard label, such as `lizard-medium-ubuntu-2404`. Organizations' repos only.                                                                                                                            |
| `groundbox`  | none    | One Groundbox label, such as `groundbox-4vcpu`, `groundbox-4vcpu-arm`, `groundbox-windows-4vcpu` or `groundbox-macos`.                                                                                       |
| `checklane`  | none    | One Checklane label, such as `checklane-4vcpu`.                                                                                                                                                              |
| `avrea`      | none    | One Avrea label, such as `avrea-ubuntu-24.04-4-vcpu`, `avrea-windows-2025-4-vcpu` or `avrea-macos-26-8-vcpu`.                                                                                                |
| `luxor`      | none    | One Luxor label, such as `luxor-ubuntu-medium-4c-8g` or `luxor-macos-26-half`.                                                                                                                               |
| `flamewill`  | none    | One FlameWill label, such as `flamewill-4vcpu-16gb-ubuntu-2404`. Linux Arm only, organizations' repos only.                                                                                                  |
| `homemade`   | none    | One Homemade label, such as `homemade-small`. Organizations' repos only.                                                                                                                                     |
| `jog`        | none    | One Jog label, such as `jog-4vcpu` or `jog-max`. Private repos only.                                                                                                                                         |
| `heaven`     | none    | A Heaven label, such as `heaven-4vcpu-ubuntu-2404`: 2, 4 or 8 vCPU.                                                                                                                                          |
| `tuist`      | none    | One Tuist profile label, such as `tuist-macos` or `tuist-linux`. Organizations' repos only.                                                                                                                  |
| `bead`       | none    | One bead label, such as `bead` or `bead-large`. Skipped for public repos.                                                                                                                                    |
| `runs-on`    | none    | One RunsOn label, such as `runs-on=${{ github.run_id }}/runner=2cpu-linux-x64`.                                                                                                                              |

## Auto sizes

With `auto`, you change a job's size on the dashboard instead of in the workflow file:

```yaml
jobs:
  relay-test:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      machine: auto
      blacksmith: auto
      github: auto
```

| Input                                      | What the job gets                                      |
| ------------------------------------------ | ------------------------------------------------------ |
| `blacksmith: auto`                         | Blacksmith's runner for the job's size                 |
| `blacksmith: blacksmith-4vcpu-ubuntu-2404` | That label, as written                                 |
| `machine: auto`                            | Any of your machines, at its own size                  |
| No inputs at all                           | Every provider in your runner order, at the job's size |

- **The size** is the one you picked for the job on the Router page, or the workspace's **Default size** under **Settings** there. It starts at 2 vCPU. To pick one, find the job under **Jobs** and open its vCPU menu. For a repo that isn't routed yet, pick sizes in **Route a repo** on the same page; they apply from the first run.
- **A provider without that size** uses its next size up. If it has nothing that big, the job skips it, and the Activity page says why. GitHub-hosted has standard runners up to 2 vCPU.
- **Runs on**, next to the size, sends one job to a provider before the rest of your runner order. Only providers in the order can be picked. If the provider is in the order more than once, only its first step moves up.
- A job whose relay names its labels shows under **Jobs** as set in its workflow file. Its size and runner stay in the file.
- A job shows under **Jobs** once it has run with the RelayRunner GitHub App installed.
- Auto sizes are Linux x64 unless the relay sets `os` or `arch`.
- **Linux jobs run Ubuntu 24.04** on every provider, GitHub included (`ubuntu-24.04`, not `ubuntu-latest`, which is 26.04), so a job gets the same image wherever it lands. For 26.04, name the label in the relay.

## Which router config

| Input    | Default         | What it is                                                                                                          |
| -------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `router` | the usual order | One of your workspace's [router configs](/docs/concepts/runner-order#router-configs), such as `lite`, for this job. |

```yaml
with:
  router: lite
```

- **The job walks that config's order** instead of its repo's own or the workspace's.
- **A config the workspace doesn't have fails the relay** with the reason, rather than send the job somewhere the config was meant to keep it from.
- **A job under `jobs` can set its own `router`.** Otherwise it uses the relay's.
- **Needs relay 1.7.0 or later.**

## Several jobs from one relay

A workflow with many routed jobs can use one relay for all of them. List each job under `jobs`, with the inputs its own relay would take, or `auto` to use its size from the Router page. Each job reads its runner from the `runners` output by name.

```yaml
jobs:
  relay:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      jobs: |
        test: auto
        e2e: { os: linux, cpus: 8 }
        lint: { github: ubuntu-latest }
        shard: { os: linux, cpus: 4, count: 4 }

  test:
    needs: relay
    runs-on: ${{ fromJSON(needs.relay.outputs.runners).test }}

  shard:
    needs: relay
    strategy:
      matrix:
        part: [1, 2, 3, 4]
    runs-on: ${{ fromJSON(needs.relay.outputs.runners).shard[strategy.job-index] }}
```

- `count` gives a matrix job one runner per leg, as a list. Read a leg's runner with `strategy.job-index`.
- Every job gets its runner when the relay runs, so put the relay where all of its jobs are about to start. A job that starts much later can get a runner your runner order wouldn't pick by then.
- Self-hosted machines don't take these jobs. Give a job that should run on a machine a relay of its own. For a matrix job that only ever runs on your own runners, put their labels straight in `runs-on`: GitHub hands each leg to the first free runner, and the job still shows in your reports.
- If any job has no runner, the relay fails with each job's reason, and none of its jobs start.
- Each job shows on the Router page as `relay-<job>`, where a relay of its own would be, so a size you set there applies either way.
- Automatic retries skip jobs routed this way. After **Re-run failed jobs**, a job that went back to a provider the Router now skips runs the relay again, which re-runs all of its jobs.
- Needs relay 1.3.0 or later.

## Output

| Output    | What it is                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------- |
| `runner`  | The label to put in the next job's `runs-on`.                                                            |
| `runners` | With `jobs`: a JSON object of each job's label, or list of labels with `count`. Read it with `fromJSON`. |

## Requirements

- The [RelayRunner GitHub App](https://github.com/apps/relayrunner) is installed on the repo's owner and connected to a workspace.
- If your organization limits which actions and reusable workflows can run, allow `relayrunner/actions/*`.

## Versions

`@v1` gets fixes and new features without breaking changes. See [releases](https://github.com/relayrunner/actions/releases).

## Good to know

- **One relay per job, or one for several with `jobs`.** Jobs that share one relay's `runner` output won't all run. Give each job its own relay, or list them under [`jobs`](#several-jobs-from-one-relay).
- **It shows as `relay-<job> / RelayRunner`** in the workflow run, and finishes in about a second.
- **No minutes.** The relay runs on `runs-on: relayrunner`, which needs no runner. Don't give any runner of your own the `relayrunner` label, or it may take relays instead.

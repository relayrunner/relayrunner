# Runner pick spec

This is the human-written spec for how the Router picks a runner for a relay job that asks for a machine shape. The TLA+ model in `RunnerPick.tla` is generated from it and checked with everystate (see [Running the model](#running-the-model)). When the spec and the model disagree, fix the model to match the spec, and change the spec only when the intended behaviour changes.

The spec describes what the pick must guarantee, not how the code does it. It names the functions each rule stands for so a reader can check the model against the code.

## Scope

This is the backbone: the smallest slice of the pick that still decides which runner a job gets. A job asks for a shape with the `os`, `arch` and `cpus` inputs it passes to `relay.yml`, and the Router walks the workspace's runner order and takes the first step that can run it.

```yaml
jobs:
  relay:
    uses: relayrunner/actions/.github/workflows/relay.yml@v1
    with:
      os: linux
      arch: x64
      cpus: 4
```

The backbone assumes:

- The job sets all three inputs, and its `os` is Linux or macOS.
- The repo is private and belongs to an organization.
- Each machine has one shape (no VM), is shared with anyone, and has a free slot.
- A hosted provider is either up or blocked. GitHub is always up.
- Each pick sees one snapshot of every machine and provider, and only one job is picked.

These are the layers to add next, in this order:

1. Providers that recently missed a job or are unhealthy, and the fallback to them when nothing else fits.
2. Who can use a machine: machines shared only with their owner, public repos and personal accounts.
3. Machine slots, holds, and jobs from several workspaces picked at the same time.
4. Waiting for a full machine, draining the waiting line, and giving up.

A fuller model with all four layers was checked at commit `ff874ef3` and can be brought back from there.

## Terms

- **Step**: one entry of the workspace's runner order. `machine` is the workspace's self-hosted machines. Every other step is a hosted provider, such as `github` or `blacksmith`. A step appears in the order at most once.
- **Shape**: an `os`, an `arch` and a number of CPUs. A job asks for one, a machine has one, and a hosted provider sells several.
- **Down**: a machine that is offline or paused, or a hosted provider that is blocked. Blocked covers a minutes, spend or start limit, the provider holding the job, and the provider having no access to the repo. The Router always skips a step for these reasons.

## Inputs

| Input        | Meaning                                                | Code                              |
| ------------ | ------------------------------------------------------ | --------------------------------- |
| `job`        | the shape the job asks for                             | `relayShape`                      |
| `order`      | the workspace's runner order                           | `readRunnerOrder`                 |
| `Catalog[p]` | the shapes hosted provider `p` sells                   | `labelForShape`, `sellsPlatform`  |
| `Shape[m]`   | machine `m`'s shape                                    | `machineCpus`, `machineLabels`    |
| `down`       | the machines and providers that are down for this pick | the checks `decideRoute` is given |

## Rules

**R1. Fit.** A shape fits the job when it has the job's `os` and `arch` and at least the job's `cpus`. (`fits`, `labelForShape`)

**R2. The machine step** can run the job when some machine is up and its shape fits. It runs the job on such a machine. (`pickMachine`, `chooseMachine`)

**R3. A hosted step** can run the job when the provider is up and sells a shape that fits. It runs the job on the smallest such shape. (`labelForShape`)

**R4. The walk.** The Router walks the order from the top, skips each step that can't run the job, and answers with the first step that can. (`decideRoute`)

**R5. No runner.** When no step in the order can run the job, the job gets no runner and the relay fails.

## Properties

These are what the model checker checks. Each one names the rules it rests on.

**P1. Right platform.** The runner has the job's `os` and `arch`. (R1)

**P2. Enough CPUs.** The runner has at least the job's `cpus`. (R1)

**P3. Real and up.** A machine runner is a machine that's up, with that machine's shape. A hosted runner is a shape its provider sells, and the provider is up. (R2, R3)

**P4. Smallest that fits.** A hosted runner is the smallest shape its provider sells that fits the job. (R3)

**P5. First fit.** The runner comes from a step in the order, and no earlier step could have run the job. (R4)

**P6. No runner only when nothing fits.** The job gets no runner only when no step in the order could run it. (R5)

**P7. Every job is answered.** Every pick ends with a runner or with none. (R4, R5)

## Running the model

```sh
apps/api/specs/runner-pick/check.sh
```

The script runs the two test files in this folder. `model.test.ts` model-checks `MCRunnerPick.cfg` and expects it to pass, and runs each mutation and expects it to break its property. `conformance.test.ts` checks the real code against the model. CI runs both with the rest of the tests (`pnpm test`), so a change to the model or to the pick that breaks either one fails the pull request.

To run the model alone and see the checker's full output, such as a counterexample, use `npx everystate MCRunnerPick.tla` from this folder, or `npx everystate -config mutations/LargestSize.cfg MCRunnerPick.tla` for a mutation.

`MCRunnerPick.tla` sets the bounds:

- Steps: `machine`, `github` and `blacksmith`, in every order. Blacksmith can be blocked.
- Machines: an 8-CPU Linux x64 box and a 10-CPU macOS arm64 Mac, each up or down.
- Jobs: Linux or macOS, x64 or arm64, and 2, 4, 8 or 16 CPUs.

The check covers 2,984 states and takes under a second. The model was last confirmed against the code at commit `ff874ef3`.

## Mutations to confirm the checks can fail

Each of these is a `.cfg` in `mutations/` that sets the model's `Mutation` constant to break one rule of the walk. Each must make the named property fail.

| Mutation                                           | File              | Fails |
| -------------------------------------------------- | ----------------- | ----- |
| R3 picks the largest shape instead of the smallest | `LargestSize.cfg` | P4    |
| R1 ignores `cpus`                                  | `IgnoreCpus.cfg`  | P2    |
| R2 and R3 use steps that are down                  | `IgnoreDown.cfg`  | P3    |

## Checking the real code

`conformance.test.ts` runs the real Router against the model. Each scenario sets up the machines and providers, runs one real pick, records the walk as a trace in the model's terms, and asks everystate whether the model allows that run (`everystate conform`). It runs with the rest of the tests:

```sh
pnpm vitest run apps/api/specs/runner-pick/conformance.test.ts
```

What is real and what stands in:

| Part                                                                         | In the test                                                                               |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Router Durable Object: `route`, `decideRoute`, `pickMachine`                 | Real                                                                                      |
| MachineLink holds (`reserve`)                                                | Real                                                                                      |
| The job's labels and size (`autoPick`, `resolveAutoInputs`, `labelForShape`) | Real, with the Router's input built the way `pick-runner.ts` builds it                    |
| Machines, the workspace, its member and its runner order                     | Rows in the test D1 database. A paused machine has `paused_at` set                        |
| A machine's live status                                                      | Stand-in: its socket isn't there, so the test says whether it's online                    |
| GitHub                                                                       | Stand-in: the org's installed Apps (Blacksmith's is left off to block it) and repo access |

`decideRoute` reports every walk through `pick-trace.ts`, with the steps it skipped and its answer, and the test turns that into the model's `Skip`, `TakeMachine`, `TakeHosted` and `GiveUp` steps. Nothing watches the walks in production.

The model's catalog comes from `labelForShape`, so the test checks the Router against the catalog the code has today. A mistake in the catalog itself isn't caught.

The scenarios are 8 written ones and 60 random picks from a fixed seed. Each passes when everystate says the trace conforms. A failure prints the observation the model refused, the closest steps it allows, and the whole trace. `RUNNER_PICK_TRACES=<file>` writes every scenario's trace to a file.

To confirm the test can fail, these changes to the real code were each made and undone:

| Change                                                           | Fails                                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------- |
| A machine fits however many CPUs the job asks for (`enoughCpus`) | A job too big for every machine, and three random scenarios |
| The Router uses paused machines (all three of its checks)        | A paused machine is skipped                                 |
| A trace claims Blacksmith took a job a machine took              | The trace is refused (a test of its own)                    |

The Router checks for paused machines in three places, so removing any one of them leaves the pick unchanged.

## Findings

The fuller model at commit `ff874ef3` found one issue that is outside the backbone: a job whose `queued` webhook arrives after its 10-minute hold lapsed (`ROUTE_HOLD_MS`) can still be sent to its machine, which may by then have given that slot to another job. It comes back into scope with machine slots and holds (layer 3).

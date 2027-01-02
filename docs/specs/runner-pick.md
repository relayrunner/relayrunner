# Runner pick

This is the readable spec for how the Router picks a runner. The TLA+ models in `apps/api/specs/runner-pick/` and `apps/api/specs/router-walk/` are written from it. Property tests run generated jobs through the real `decideRoute` and `labelForShape`. When the spec and a model disagree, fix the model to match the spec. Change the spec only when the intended behaviour changes.

Conflicts with earlier specs are listed in [conflicts.md](conflicts.md). This document follows the published routing docs and the current code.

## Scope

A relay names the runners a job may use, either as a shape (`os`, `arch`, `cpus`) or as one label per provider. The Router walks the workspace's runner order and answers with the first step that can take the job.

The walk itself sees labels. A shaped relay is turned into those labels first: each hosted provider gets the smallest size it sells that fits, and a machine fits when its OS, arch and CPUs match.

This spec covers:

- The order walk, including steps the relay did not name
- Public repositories never going to a machine, or to a hosted provider that skips public repos
- A machine that is free, full, missing, or unhealthy
- A hosted provider that is up, over a limit, without access, unhealthy, or busy
- Waiting on a busy hosted provider after the walk
- Last resort when nothing fitted on the first pass
- The smallest hosted size that fits a shaped job

It leaves out sandbox and Balance steps, auto retries, which machine a pick prefers, and reads that change in the middle of one pick.

## Terms

- **Step**: one entry of the runner order. `machine` is the workspace's self-hosted machines. Every other step is GitHub or a hosted provider.
- **Configured**: the relay named at least one label for that step.
- **Down / hard skip**: the step cannot take the job even as a last resort. Examples: not configured, public repo, no machine, a limit, `not_installed`.
- **Last resort**: a skip the Router will still use when nothing else fitted. Examples: `provider_unhealthy`, `machine_unhealthy`, `provider_no_access` other than `not_installed`, `github_budget_spent`.
- **Busy**: a hosted provider or GitHub that is at a running limit or backed up, but could take the job later.

## Rules

**R1. Fit.** A machine or hosted shape fits the job when it has the job's OS and arch and at least the job's CPUs. A hosted provider's runner is the smallest size it sells that fits. (`fits`, `labelForShape`)

**R2. Walk.** The Router walks the order from the top and skips each step that cannot take the job now. A step the relay did not name is skipped as `not_configured`. A provider missing from the order is never used. (`decideRoute`)

**R3. Machine step.** A public repo skips machines. Otherwise the step takes a machine when `pickMachine` returns a route label. A full machine is `machine_full`. No machine is `no_machine`. An unhealthy machine is `machine_unhealthy`. (`machineStep`)

**R4. Hosted step.** A public repo skips a provider that does not take public repos. A provider over a limit, without access, unhealthy, or busy is skipped with that reason. Otherwise the step answers with the job's label for it. (`hostedStep`, `githubStep`)

**R5. First fit.** The first step that can take the job now gets it. No earlier step could have taken it.

**R6. Busy wait.** When no step took the job, and some skipped step is busy without exceeding the account, the job goes to the first such step and waits there. (`decideRoute` after the loop)

**R7. Last resort.** When nothing fitted and nothing is waiting on a busy provider, the Router tries last resorts in this order: the first unhealthy provider or unhealthy machine; then the first `provider_no_access` whose cause is not `not_installed`; then GitHub over its budget, unless a machine was full. A last-resort machine is picked again with health ignored. (`lastResort`)

**R8. No runner.** When no step can take the job, even as a last resort, `decideRoute` answers with no runner. The Router then waits if a machine was full (`waitsForMachine`); otherwise the relay fails.

**R9. Last resort before a machine wait.** An unhealthy provider that can still take the job as a last resort wins over waiting for a full machine.

## Properties

**P1. Only ordered and configured.** The chosen step is in the order, and the relay named it.

**P2. Public repos stay off machines.** A public repo's job never goes to a machine, and never to a provider that skips public repos.

**P3. First fit.** A normal pick is the first step that could take the job.

**P4. Last resort only when stuck.** A last-resort pick happens only when every step was skipped on the first pass, and only for a last-resort reason.

**P5. Fail only when nothing fits.** No runner only when no step could take the job, including last resorts, and no busy provider is waiting.

**P6. Smallest that fits.** A hosted label chosen for a shape is the smallest size that provider sells that is at least the job's CPUs.

**P7. Every job is answered.** Every walk ends with a runner, a wait, or no runner.

## What the checks cover

The shape model uses `machine`, `github` and `blacksmith`, two machines, and jobs of 2 to 16 CPUs. The walk model uses `machine`, `github`, `blacksmith` and `boat`, every order of those four, public and private repos, and the skip reasons above.

Property tests generate orders, labels, and check answers, run `decideRoute`, and compare the answer with an oracle written from R2–R8. Failures shrink the order and the world and print the seed.

## Mutations

Each mutation must break the named property:

| Mutation                                            | Property                    |
| --------------------------------------------------- | --------------------------- |
| A hosted step picks the largest size                | P6                          |
| Fit ignores CPUs                                    | Enough CPUs                 |
| The walk uses steps that are down                   | Real and up                 |
| Last resort also picks a provider over its limit    | Last resort respects limits |
| An unhealthy-only job fails instead of falling back | Last resort when unhealthy  |

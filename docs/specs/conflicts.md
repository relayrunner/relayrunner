# Spec conflicts

These disagreements are left open. The checks in this folder follow the published docs and the current code, and they record the other readings instead of silently picking one.

## Unhealthy provider, and nothing else can take the job

When every other step is skipped and the only remaining hosted provider is unhealthy, three readings exist:

| Source                                                                        | What it says                                                                                                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current code (`lastResort` in `apps/api/src/routing/routing.ts`)              | The job goes to the first unhealthy provider as a last resort. The existing test is named "still takes the job when nothing else can".                     |
| Published docs (`apps/site/src/content/docs/docs/concepts/routing.md`)        | "When no other step can take a job, the Router still sends it to the skipped runner type rather than failing the relay."                                   |
| Router-walk on `claude/project-thread-xteo1x` (`docs/specs/router-walk/`)     | After the walk, fall back to a provider skipped as unhealthy or recently missed.                                                                           |
| Runner-pick backbone on PR #917 (`apps/api/specs/runner-pick/runner-pick.md`) | When no step can run the job, the job gets no runner and the relay fails. That backbone left unhealthy providers out of scope.                             |
| Fuller runner-pick at `ff874ef3`                                              | When no step fits and some hosted step is unhealthy, the job goes to the first unhealthy step.                                                             |
| A local-only contract on Atticus's Mac                                        | Reportedly disagrees with router-walk about whether the job fails or falls back. That file is not in this repository, and this environment cannot read it. |

The property tests and the router-walk model follow the published docs and the current code: last resort, not failure. `FailWhenUnhealthyOnly` in the router-walk model is the other reading. Model-checking that configuration is expected to break `LastResortWhenUnhealthy`, which is how the conflict stays visible.

If the local contract is the intended rule, that is a product decision. The code and the published docs would then both need to change. These checks do not make that change.

## Router-walk's "missed" fallback versus today's last resort

The November router-walk model treated a recent miss as its own skip reason, and fell back to the first missed provider after unhealthy ones. The fuller runner-pick model did the same, and said an unhealthy step wins over an earlier missed step.

Today a hosted provider that recently missed a repo is skipped as `provider_no_access` with a cause other than `not_installed`. `lastResort` then tries, in order:

1. `provider_unhealthy` or `machine_unhealthy`
2. `provider_no_access` whose cause is not `not_installed`
3. `github_budget_spent`, unless a machine was full

So a last resort can now land on a provider that was skipped for access, which the old router-walk `FallbackOnlyWhenStuck` property forbade. The adapted spec follows `lastResort`. The old "missed" wording is historical.

## Last resort versus waiting for a full machine

The fuller runner-pick spec said a soft fallback wins over waiting: a job with an unhealthy provider and a full machine goes to the provider. Current `decideRoute` does that, because last resort runs before the Router calls `waitsForMachine`. The runner-pick backbone never modelled waiting, so it would have failed the relay instead. The waiting-line spec records the current order.

## Machine slots after a reconnect

PR #895 found that `hello` sets `running` to 0, so a reserve can land before the first `status` and the CLI then refuses the job. Current `handleFrame` still sets `running: 0` on hello (`apps/api/src/durable-objects/machine-session.ts`). The reconnect configuration still expects `NoWastedSend` to fail. The proposed hello fix is not in the code, and this work does not apply it.

## A job that starts after its hold lapses

The fuller runner-pick model found that `Router.claim` accepts a route until `ROUTE_TTL_MS` (24 hours), while a hold lasts `ROUTE_HOLD_MS` (10 minutes), and `MachineLink.send` does not check slots. Current `claim` still keys off `ROUTE_TTL_MS` only (`apps/api/src/durable-objects/router.ts`). The machine-slots spec records this as an open finding. The base model assumes a job starts while its hold is live.

## Waiting-line drain race from November

The Specular Lite run on `70f63fc` found that `noMachine` could write a handed-off job back into the line. Current `noMachine` re-reads `wait:<id>` before it writes. The waiting-line model follows that re-read. If a later change drops the re-read, the model or the drain property test should fail.

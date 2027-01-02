# Spec-driven checks for the Router

These documents describe how the Router is supposed to behave. Each one is a readable spec. A TLA+ model checks that the spec's rules keep the listed properties. Property tests then run generated inputs against the real implementation, so a change that drifts from the spec fails with a shrunk counterexample.

The workflow is:

1. Read the spec. It says what must happen, and names the functions it stands for.
2. Model-check the TLA+ written from that spec. A pass covers the model at the stated bounds.
3. Run the property tests against the real code. A failure prints the seed, the original input, and the shrunk input that still fails.
4. When a spec, a model, and the code disagree, record the conflict. Do not change product behaviour or weaken a property just to make a check pass.

## Specs

| Spec                                 | What it covers                                                                     | Checks                          |
| ------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------- |
| [runner-pick.md](runner-pick.md)     | How `decideRoute` walks the runner order and picks a runner                        | `apps/api/specs/runner-pick/`   |
| [machine-slots.md](machine-slots.md) | How a connected machine's slots and holds are shared                               | `apps/api/specs/machine-slots/` |
| [waiting-line.md](waiting-line.md)   | Jobs that wait for a full machine, and how the line is drained                     | `apps/api/specs/waiting-line/`  |
| [conflicts.md](conflicts.md)         | Places where earlier specs, published docs, and a reported local contract disagree | none: these stay open           |

## Running the checks

```sh
pnpm test:specs
```

That runs the model checks and the property tests. CI runs the same files with the rest of `pnpm test`.

To model-check one spec and read a counterexample:

```sh
npx everystate apps/api/specs/runner-pick/MCRunnerPick.tla
npx everystate -config apps/api/specs/machine-slots/Reconnect.cfg apps/api/specs/machine-slots/MachineSlots.tla
```

`everystate` is already a workspace dependency, so Java is not required.

## What a failure means

- A model-check failure is a counterexample in the spec's own steps. Decide whether the model allowed a step the code cannot take, or whether the spec's promise is broken.
- A property-test failure is a generated input the real code answered differently from the spec. The report includes the seed so the same case can be replayed, and a shrunk input that still fails.
- A mutation or a deliberately broken picker is supposed to fail. Those tests exist so a check that can never fail is not mistaken for a proof.

The Tear models in `apps/api/src/durable-objects/*.tear.ts` still check relay counting and the waiting line against the real Durable Objects (`pnpm test:tear`). They are separate from this workflow.

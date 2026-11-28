---
"relayrunner": minor
---

`relayrunner benchmark` now tries a provider on a workflow that doesn't go through a relay yet. Instead of asking you to run `relayrunner init` and come back, it routes the workflow on a branch named `relayrunner/benchmark-<provider>`, shows you the change, and runs the evaluation from a push to that branch, so your default branch stays as it is. Once the evaluation is over, it offers to delete the branch.

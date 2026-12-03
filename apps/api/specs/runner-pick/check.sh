#!/bin/sh
# Model-checks RunnerPick.tla and its mutations (model.test.ts), then checks the real Router
# against the model (conformance.test.ts). CI runs the same tests with the rest (`pnpm test`).
set -eu
cd "$(dirname "$0")/../../../.."
exec pnpm vitest run apps/api/specs/runner-pick

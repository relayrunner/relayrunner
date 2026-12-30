#!/usr/bin/env bash
# Sets a CI step's `changed` output (.github/workflows/ci.yml): "false" when the pull request, or
# the merge to main, left every given path alone, so the job can skip its work.
#
#   scripts/ci-changed.sh <path>...
#
# HEAD^1 is a pull request's base, because GitHub checks out its merge commit, and the commit before
# on main, where every merge is squashed into one. Both need a checkout with fetch-depth 2. A run
# started by hand, a change to CI itself, or a failed diff counts as changed.
set -euo pipefail

changed=true
if [ "$GITHUB_EVENT_NAME" != workflow_dispatch ] &&
  git diff --quiet HEAD^1 HEAD -- "$@" .github/workflows/ci.yml .github/actions/install scripts/ci-changed.sh .nvmrc; then
  changed=false
fi
echo "changed=$changed" | tee -a "$GITHUB_OUTPUT"

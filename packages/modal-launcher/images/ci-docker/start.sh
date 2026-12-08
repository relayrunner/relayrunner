#!/bin/bash
# Sandbox entrypoint for the relayrunner-ci-docker image: starts Docker when the sandbox can run it,
# turns on the cache hooks when a cache volume is mounted, then runs GitHub's runner for one job.
set -u
log() { echo "[relayrunner] $*"; }

if [ -d /cache ]; then
  export ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/relayrunner/restore.sh
  export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/relayrunner/save.sh
  log "cache volume at /cache: restore and save hooks on"
fi

/opt/relayrunner/dockerd.sh start || log "Docker isn't available in this sandbox"

exec /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"

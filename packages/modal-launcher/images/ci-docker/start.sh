#!/bin/bash
# Sandbox entrypoint: starts Docker when the sandbox can run it (the VM runtime), then runs GitHub's
# runner for one job. The cache action (relayrunner cache) restores and saves the job's caches itself.
set -u
log() { echo "[relayrunner] $*"; }

/opt/relayrunner/dockerd.sh start || log "Docker isn't available in this sandbox"

exec /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"

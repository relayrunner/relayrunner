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

# With a saved Docker cache, restore.sh unpacks it and starts dockerd itself: starting it here would
# mean stopping it again before the unpack, and dockerd is slow to stop.
if [ ! -f /cache/docker.tar.zst ]; then
  /opt/relayrunner/dockerd.sh start || log "Docker isn't available in this sandbox"
fi

exec /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"

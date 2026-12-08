#!/bin/bash
# Sandbox entrypoint for the relayrunner-ci-docker image: starts Docker when the sandbox can run it,
# turns on the cache hooks when a cache volume is mounted, then runs GitHub's runner for one job.
set -u
log() { echo "[relayrunner] $*"; }

# Snapshot mode: the launcher mounts the repo's last saved snapshot of /var/lib/docker (a Modal
# directory snapshot) before the job, and takes a new one after it when the job may save.
if [ "${RELAYRUNNER_CACHE_MODE:-}" = snapshot ]; then
  for _ in $(seq 1 300); do [ -f /tmp/relayrunner-cache/mounted ] && break; sleep 0.1; done
  /opt/relayrunner/dockerd.sh start || log "Docker isn't available in this sandbox"
  /opt/relayrunner/fingerprint.sh docker > /tmp/cache.fp
  export ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/relayrunner/snapshot-status.sh
  [ "${RELAYRUNNER_CACHE_SAVE:-}" = 1 ] && export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/relayrunner/snapshot-save.sh
  exec /home/runner/run.sh --jitconfig "$RUNNER_JIT_CONFIG"
fi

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

#!/bin/bash
# start | stop the Docker daemon, logging to /tmp/dockerd.log.
set -u
case "${1:-}" in
  start)
    docker info >/dev/null 2>&1 && exit 0
    dockerd --data-root /var/lib/docker >>/tmp/dockerd.log 2>&1 &
    for _ in $(seq 1 200); do
      docker info >/dev/null 2>&1 && { echo "[relayrunner] dockerd up ($(docker info -f '{{.Driver}}') driver)"; exit 0; }
      sleep 0.1
    done
    echo "[relayrunner] dockerd didn't start:"; tail -20 /tmp/dockerd.log; exit 1
    ;;
  stop)
    pgrep -x dockerd >/dev/null || exit 0
    # Stop running containers first so dockerd has nothing to wait on, then ask it to exit.
    ids=$(docker ps -q 2>/dev/null); [ -n "$ids" ] && docker kill $ids >/dev/null 2>&1
    pkill -x dockerd
    for _ in $(seq 1 100); do pgrep -x dockerd >/dev/null || break; sleep 0.1; done
    pgrep -x dockerd >/dev/null && { echo "[relayrunner] dockerd slow to stop, killing it"; pkill -9 -x dockerd; }
    pkill -x containerd 2>/dev/null
    for _ in $(seq 1 30); do pgrep -x containerd >/dev/null || break; sleep 0.1; done
    pkill -9 -x containerd 2>/dev/null; exit 0
    ;;
esac

#!/bin/bash
# start | stop the Docker daemon, logging to /tmp/dockerd.log.
set -u
case "${1:-}" in
  start)
    docker info >/dev/null 2>&1 && exit 0
    dockerd --data-root /var/lib/docker >>/tmp/dockerd.log 2>&1 &
    for _ in $(seq 1 120); do
      docker info >/dev/null 2>&1 && { echo "[relayrunner] dockerd up ($(docker info -f '{{.Driver}}') driver)"; exit 0; }
      sleep 0.5
    done
    echo "[relayrunner] dockerd didn't start:"; tail -20 /tmp/dockerd.log; exit 1
    ;;
  stop)
    pkill -x dockerd 2>/dev/null || exit 0
    for _ in $(seq 1 60); do pgrep -x dockerd >/dev/null || exit 0; sleep 0.5; done
    pkill -9 -x dockerd; pkill -9 -x containerd 2>/dev/null; exit 0
    ;;
esac

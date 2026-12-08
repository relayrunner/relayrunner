#!/bin/bash
# start | stop the Docker daemon, logging to /tmp/dockerd.log.
set -u
case "${1:-}" in
  start)
    docker info >/dev/null 2>&1 && exit 0
    # A killed dockerd (see stop) leaves pid files that stop a new one from starting.
    rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid
    dockerd --data-root /var/lib/docker >>/tmp/dockerd.log 2>&1 &
    for _ in $(seq 1 200); do
      docker info >/dev/null 2>&1 && { echo "[relayrunner] dockerd up ($(docker info -f '{{.Driver}}') driver)"; exit 0; }
      sleep 0.1
    done
    echo "[relayrunner] dockerd didn't start:"; tail -20 /tmp/dockerd.log; exit 1
    ;;
  stop)
    # SIGTERM can leave dockerd hanging for 10s or more in a Modal VM, so this kills it outright.
    # That's a crash as far as Docker is concerned: its metadata (BoltDB, json files written by
    # rename) is crash-safe, and the page cache still holds every write, so the data dir is
    # consistent to copy or snapshot afterwards. The next dockerd start recovers it as after a crash.
    pgrep -x dockerd >/dev/null || exit 0
    ids=$(docker ps -q 2>/dev/null); [ -n "$ids" ] && docker kill $ids >/dev/null 2>&1
    pkill -9 -x dockerd; pkill -9 -x containerd; pkill -9 -f containerd-shim 2>/dev/null
    for _ in $(seq 1 50); do pgrep -x dockerd >/dev/null || pgrep -x containerd >/dev/null || break; sleep 0.1; done
    sync
    exit 0
    ;;
esac

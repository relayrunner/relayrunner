#!/bin/bash
# Runner hook before each job: unpack the repo's cache from its volume onto local disk. Docker's
# data dir only restores with dockerd stopped, so it's restarted around it.
set -u
start=$(date +%s.%N)
if [ ! -f /cache/docker.tar.zst ] && [ ! -f /cache/home.tar.zst ]; then
  echo "[relayrunner] cache: cold (nothing saved for this repo yet)"; exit 0
fi
if [ -f /cache/docker.tar.zst ]; then
  /opt/relayrunner/dockerd.sh stop
  rm -rf /var/lib/docker && mkdir -p /var/lib/docker
  tar -I 'zstd -T0' -xf /cache/docker.tar.zst -C /var/lib
  /opt/relayrunner/dockerd.sh start
fi
[ -f /cache/home.tar.zst ] && tar -I 'zstd -T0' -xf /cache/home.tar.zst -C "$HOME"
echo "[relayrunner] cache: restored $(du -ch /cache/*.tar.zst 2>/dev/null | tail -1 | cut -f1) in $(echo "$(date +%s.%N) - $start" | bc)s"

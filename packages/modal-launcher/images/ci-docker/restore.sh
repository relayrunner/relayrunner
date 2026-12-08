#!/bin/bash
# Runner hook before each job: unpack the repo's cache from its volume onto local disk, then start
# Docker on it. Prints how long each part took.
set -u
now() { date +%s.%N; }
since() { printf '%.1f' "$(echo "$(now) - $1" | bc)"; }
start=$(now)
if [ ! -f /cache/docker.tar.zst ] && [ ! -f /cache/home.tar.zst ]; then
  echo "[relayrunner] cache: cold (nothing saved for this repo yet)"
  /opt/relayrunner/dockerd.sh start >/dev/null || true
  exit 0
fi
parts=""
if [ -f /cache/docker.tar.zst ]; then
  t=$(now)
  /opt/relayrunner/dockerd.sh stop   # normally not running: start.sh leaves it to us
  rm -rf /var/lib/docker
  tar -I 'zstd -T0' -xf /cache/docker.tar.zst -C /var/lib
  parts="$parts docker unpack $(since "$t")s"
  t=$(now)
  /opt/relayrunner/dockerd.sh start >/dev/null
  parts="$parts, dockerd start $(since "$t")s"
fi
if [ -f /cache/home.tar.zst ]; then
  t=$(now)
  tar -I 'zstd -T0' -xf /cache/home.tar.zst -C "$HOME"
  parts="$parts, npm unpack $(since "$t")s"
fi
/opt/relayrunner/fingerprint.sh > /tmp/cache.fp
echo "[relayrunner] cache: restored $(du -ch /cache/*.tar.zst 2>/dev/null | tail -1 | cut -f1) in $(since "$start")s ($parts )"

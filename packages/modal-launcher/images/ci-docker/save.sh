#!/bin/bash
# Runner hook after each job, pass or fail: pack Docker's data dir and the npm cache back onto the
# repo's volume. Writes go to a temp name first so a concurrent job never reads half a file.
set -u
start=$(date +%s.%N)
/opt/relayrunner/dockerd.sh stop
if [ -d /var/lib/docker ]; then
  tar -I 'zstd -T0 -3' -cf /cache/docker.tar.zst.tmp -C /var/lib docker && mv /cache/docker.tar.zst.tmp /cache/docker.tar.zst
fi
if [ -d "$HOME/.npm" ]; then
  tar -I 'zstd -T0 -3' -cf /cache/home.tar.zst.tmp -C "$HOME" .npm && mv /cache/home.tar.zst.tmp /cache/home.tar.zst
fi
sync /cache 2>/dev/null || sync
echo "[relayrunner] cache: saved $(du -ch /cache/*.tar.zst 2>/dev/null | tail -1 | cut -f1) in $(echo "$(date +%s.%N) - $start" | bc)s"

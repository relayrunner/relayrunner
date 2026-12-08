#!/bin/bash
# Runner hook after each job in snapshot mode, set only when the launcher says this job may save
# (a trusted ref). Stops Docker so its data dir holds still, then asks the launcher (outside the
# sandbox) to snapshot /var/lib/docker and waits for it. Skips when the job added nothing.
set -u
now() { date +%s.%N; }
since() { printf '%.1f' "$(echo "$(now) - $1" | bc)"; }
start=$(now)
mkdir -p /tmp/relayrunner-cache
if /opt/relayrunner/fingerprint.sh docker | cmp -s - /tmp/cache.fp; then
  echo skip > /tmp/relayrunner-cache/ready
  echo "[relayrunner] cache: unchanged, no new snapshot"
  exit 0
fi
t=$(now); /opt/relayrunner/dockerd.sh stop; stopped=$(since "$t")
echo save > /tmp/relayrunner-cache/ready
for _ in $(seq 1 1200); do [ -f /tmp/relayrunner-cache/saved ] && break; sleep 0.1; done
if [ -f /tmp/relayrunner-cache/saved ]; then
  echo "[relayrunner] cache: $(cat /tmp/relayrunner-cache/saved) (dockerd stop ${stopped}s, hook ${stopped:+$(since "$start")}s)"
else
  echo "[relayrunner] cache: the launcher didn't take a snapshot within 120s"
fi

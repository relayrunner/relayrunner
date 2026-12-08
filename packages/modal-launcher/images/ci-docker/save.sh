#!/bin/bash
# Runner hook after each job, pass or fail: pack Docker's data dir and the npm cache back onto the
# repo's volume. Only trusted refs save (the default branch, or RELAYRUNNER_CACHE_SAVE=1 from the
# launcher), so a pull request can't poison what the next default-branch job starts from. Skips the
# upload when the job added nothing. Writes go to a temp name first so a reader never sees half a file.
set -u
now() { date +%s.%N; }
since() { printf '%.1f' "$(echo "$(now) - $1" | bc)"; }
start=$(now)

default=$(grep -o '"default_branch": *"[^"]*"' "${GITHUB_EVENT_PATH:-/dev/null}" 2>/dev/null | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
if [ "${RELAYRUNNER_CACHE_SAVE:-}" != 1 ] && { [ -z "$default" ] || [ "${GITHUB_REF:-}" != "refs/heads/$default" ] || [ "${GITHUB_EVENT_NAME:-}" = pull_request_target ]; }; then
  echo "[relayrunner] cache: not saved (${GITHUB_REF:-unknown ref} isn't the default branch; caches only save from trusted refs)"
  exit 0
fi

if [ -f /tmp/cache.fp ]; then
  /opt/relayrunner/fingerprint.sh > /tmp/cache.fp.after
  if cmp -s /tmp/cache.fp /tmp/cache.fp.after; then
    echo "[relayrunner] cache: unchanged, nothing to save (checked in $(since "$start")s)"
    exit 0
  fi
  echo "[relayrunner] cache: changed since restore ($(diff /tmp/cache.fp /tmp/cache.fp.after | grep -c '^[<>]') entries), saving"
fi

parts=""
t=$(now); /opt/relayrunner/dockerd.sh stop; parts=" dockerd stop $(since "$t")s"
if [ -d /var/lib/docker ]; then
  t=$(now)
  tar -I 'zstd -T0 -1' -cf /cache/docker.tar.zst.tmp -C /var/lib docker && mv /cache/docker.tar.zst.tmp /cache/docker.tar.zst
  parts="$parts, docker pack $(since "$t")s"
fi
if [ -d "$HOME/.npm" ]; then
  t=$(now)
  tar -I 'zstd -T0 -1' -cf /cache/home.tar.zst.tmp -C "$HOME" .npm && mv /cache/home.tar.zst.tmp /cache/home.tar.zst
  parts="$parts, npm pack $(since "$t")s"
fi
t=$(now); sync /cache 2>/dev/null || sync; parts="$parts, sync $(since "$t")s"
echo "[relayrunner] cache: saved $(du -ch /cache/*.tar.zst 2>/dev/null | tail -1 | cut -f1) in $(since "$start")s ($parts )"

#!/bin/bash
# What the cache holds, cheaply: image ids, build cache record ids, and (unless called with
# `docker`) the npm cache index. If this matches what was there at the start of the job, the job
# added nothing and the save can be skipped.
docker images -aq --no-trunc 2>/dev/null | sort
docker builder du --verbose 2>/dev/null | awk '$1 == "ID:" { print $2 }' | sort
[ "${1:-}" != docker ] && [ -d "$HOME/.npm/_cacache/index-v5" ] && find "$HOME/.npm/_cacache/index-v5" -type f | sort
exit 0

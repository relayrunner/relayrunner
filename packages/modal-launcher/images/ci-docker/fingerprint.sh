#!/bin/bash
# What the cache holds, cheaply: image ids, build cache record ids, and the npm cache index. If this
# matches what restore.sh saw, the job added nothing and save.sh can skip the upload.
docker images -aq --no-trunc 2>/dev/null | sort
docker builder du --verbose 2>/dev/null | awk '$1 == "ID:" { print $2 }' | sort
[ -d "$HOME/.npm/_cacache/index-v5" ] && find "$HOME/.npm/_cacache/index-v5" -type f | sort
exit 0

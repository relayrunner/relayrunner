---
"relayrunner": patch
---

Isolated jobs on Linux can use the repo's tool caches when `relayrunner connect` runs with a strict umask, such as a systemd service with `UMask=0077`. Each repo's cache folder now lets the job's runner user in, so setup no longer fails until you pass `--no-cache`.

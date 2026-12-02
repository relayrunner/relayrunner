---
"relayrunner": minor
---

Jobs in VMs on a Mac keep each repo's Docker images and build cache between runs, on a disk beside its tool caches. Only default-branch jobs save to it; other jobs get their own copy. `--docker-cache-gb` sets its size (10 GB) and `--no-docker-cache` turns it off. The total cap for caches is now 30 GB, Docker included.

---
"relayrunner": patch
---

`relayrunner connect` builds the job image again when something deletes it while it's running, such as a scheduled `docker image prune -a`. Before, every isolated job failed with "The runner exited with 125" until you restarted `connect`.

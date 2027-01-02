---
"relayrunner": minor
---

Show which router config a repo's jobs use in `relayrunner order --repo`. A repo that had its own order is now linked to a router config with that order, and no other repo can get its own: save a router config with `--router` and set `router` on the repo's relay.

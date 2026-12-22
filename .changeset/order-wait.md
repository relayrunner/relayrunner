---
"relayrunner": minor
---

`relayrunner order set` takes `:wait=Nm` on a hosted step, such as `github:wait=10m`: new jobs go to the next step while 3 or more have waited longer than that on the provider. `order` shows each step's wait.

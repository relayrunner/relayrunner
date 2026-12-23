---
"relayrunner": minor
---

`relayrunner order set` takes `:max=Nvcpu` or `:max=Njobs` on a hosted step, such as `depot:max=32vcpu`: a new job goes to the next step when the account's unfinished jobs there leave no room for it. `order` shows each step's limit.

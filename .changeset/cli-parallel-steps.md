---
"relayrunner": patch
---

`relayrunner init` now reads steps inside `parallel` groups, so a publish or cloud sign-in step there still marks the job as a deploy, and its warnings cover those steps too.

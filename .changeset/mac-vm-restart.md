---
"relayrunner": patch
"@relayrunner/mac": patch
---

After a restart, a Mac that runs jobs in VMs starts Apple's container tool by itself when `connect` or the Mac app opens. Before, the app ran jobs on the Mac itself, and Linux jobs skipped it, until you ran `container system start`.

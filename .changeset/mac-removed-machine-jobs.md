---
"@relayrunner/mac": minor
---

Removing your Mac from RelayRunner now stops the jobs it's running, instead of letting them finish. They also stop when another computer signs in with your Mac's token.

Jobs that run on the Mac itself no longer show the runner's credentials in the process list, where other users of the Mac could read them.

If something deletes the job image while your Mac is on, the app builds it again. Before, every job in a VM failed until you restarted the app.

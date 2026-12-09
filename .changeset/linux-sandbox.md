---
"relayrunner": minor
---

On Linux, `relayrunner sandbox setup` installs gVisor and a firewall, and `connect` then runs each job in its own sandbox through Docker, away from your files and local network. Until then, `connect` warns that jobs run on the machine itself.

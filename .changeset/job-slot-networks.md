---
"relayrunner": minor
---

Jobs in VMs on a Mac can't reach each other anymore. Each job slot gets its own network from Apple's container tool, which keeps networks apart. Before, jobs running at the same time shared one network, and a job that removed its VM's firewall through Docker could reach the other. If you use `relayrunner firewall on`, run it again so the firewall covers the new networks; `connect` reminds you.

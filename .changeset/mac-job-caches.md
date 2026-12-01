---
"relayrunner": minor
---

Jobs in VMs on a Mac keep each repo's tool caches between runs, such as npm's, pip's and Cargo's, so they don't download the same packages every time. Only jobs from the default branch save to a cache; other jobs read it, and their changes go away with the VM. Turn this off with `--no-cache`, change the limits with `--cache-gb`, `--cache-total-gb` and `--cache-days`, and see or clear the caches with `relayrunner cache`.

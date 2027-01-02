---
title: Repo orders are now routers
date: 2027-01-02
type: Feature
description: Each repo's own runner order is now a named router that any workflow can use.
---

- **Your jobs keep their runners.** A repo that had its own order is linked to a router with the same order, named by the runners it tries, such as `github-first`. Nothing changes in your workflows.
- **Use that router anywhere.** Set `router: <name>` on a relay in any repo.
- **See what relies on the link.** Under **Used by**, the Router page shows the linked repo and its jobs that don't name a router. **Remove** moves those jobs to the workspace's order. See [Repos linked to a router config](/docs/concepts/runner-order#repos-linked-to-a-router-config).

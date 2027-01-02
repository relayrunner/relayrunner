---
title: Create several routers
date: 2027-01-02
type: Feature
description: Add routers from the Router page, start them from a preset, and switch between them in one menu.
---

- **Add a router from the Router page.** Click **New router**, name it, and start with a copy of your default order, an empty one or a preset, such as `macos` for iOS and Mac builds. Jobs use it when their relay sets `router: <name>`. See [Router configs](/docs/concepts/runner-order#router-configs).
- **Switch between routers in one menu.** The Router page's title is now the router you're looking at. Its menu lists the others with the runners each one tries. **Default** is the order jobs walk when they don't name a router.
- **Use routers instead of a repo's own order.** Repos that already have their own order keep it, and you can still change it from the same menu. The Router page no longer gives other repos one.

---
title: See when jobs can't run on the Overview page
date: 2026-12-23
type: Feature
description: The Overview page warns you when several jobs couldn't find a runner in the past 24 hours, with the main reason and a link to fix it.
---

- **Spot it when you open the dashboard.** When 3 or more jobs couldn't find a runner in the past 24 hours, **Overview** opens with a warning that names the cause, such as "build-mac was paused, so 12 jobs couldn't run", and links to where you fix it. The alert email's subject says the same. See [Email alerts](/docs/dashboard/alerts#on-the-overview-page).
- **Hear when it gets worse.** If many more jobs fail this way after the first email, a second one tells you how many instead of waiting two days. See [How often they arrive](/docs/dashboard/alerts#how-often-they-arrive).

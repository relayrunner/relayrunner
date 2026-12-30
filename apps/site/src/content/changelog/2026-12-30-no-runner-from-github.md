---
title: See when GitHub had no runner for your job
date: 2026-12-30
type: Feature
description: A run now says when GitHub cancelled a job because it had no runner free, and how often that's happening to other workspaces.
---

When GitHub has no runner free for a job, it cancels the job after about 15 minutes and calls it "cancelled". That has been happening a lot with macOS runners. Open the run in History and it now says what happened, that your code isn't the cause, and what you can do about it.

It can also tell you if it's not just you, such as "about 20% of other workspaces' jobs on GitHub's macOS runners never got one" in the last 24 hours. Alerts for a provider that stops starting your jobs say the same about that provider. The number is a rounded percentage across many workspaces and [never shows anyone's own numbers](/docs/reference/privacy#comparisons-with-other-workspaces).

AI agents get both from `get_run_failures` and `list_alerts`. See [Activity](/docs/dashboard/activity).

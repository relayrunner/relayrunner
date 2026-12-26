---
title: Set the day a provider's month resets
date: 2026-12-24
type: Feature
description: Match a runner provider's billing month when it doesn't start on the 1st, so caps and free minutes reset on the right day.
---

- **Pick the day.** If a provider's billing month starts on another day, open the cap on its step on the **Router** page and choose when it resets. Its spend cap and the free minutes RelayRunner counts then start over on that day. See [Reset days](/docs/concepts/runner-order#reset-days).
- **From your agent too.** Agents with Allow changes on can set it with `set_provider_reset_day`.
- **Dates from your provider.** With Groundbox, Avrea, Depot or Ubicloud connected, dollar caps follow the billing month the provider reports, and you can still pick another day.
- **Free minutes dates.** The Router page now shows the reset date Groundbox and Avrea report for their free minutes, instead of the 1st.

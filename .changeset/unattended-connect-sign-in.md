---
"relayrunner": patch
---

`relayrunner connect` stops with an error when the machine isn't signed in and there's no terminal to sign in from, such as in a service or a cron job. Before, it waited for an approval nobody could give, and a service that restarts it asked for a new code every 15 minutes. Run `relayrunner login` first, as the same user.

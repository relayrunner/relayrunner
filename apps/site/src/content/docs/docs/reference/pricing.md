---
title: Pricing
description: RelayRunner is free up to 10,000 relays a day. Paid is $25 a month. Plans go by relays, not minutes.
---

RelayRunner's plans are based on how many relays you run a day, not on minutes. A job that takes an hour counts the same as one that takes ten seconds.

|                 | Free                                  | Paid                                       |
| --------------- | ------------------------------------- | ------------------------------------------ |
| Price           | $0                                    | $25 a month per workspace, plus any tax    |
| Relays a day    | Up to 10,000                          | 25,000 included                            |
| Past that       | Routing is limited until midnight UTC | Your jobs keep routing, at no extra charge |
| Relays a minute | Up to 600                             | Up to 600                                  |

Runners, minutes and team members don't change the price.

## What counts as a relay

Each time a [relay job](/docs/concepts/routing#the-relay-job) asks RelayRunner which runner to use, that's one relay. A relay that [routes several jobs](/docs/reference/relay-inputs#several-jobs-from-one-relay) counts once. Jobs without a relay and [optimized checks](/docs/concepts/optimized-checks) don't count.

The Plan page in the dashboard shows how many relays your workspace has run today.

## Do I pay for minutes?

Not to RelayRunner. Your own machines are yours, and GitHub and hosted providers bill you directly for the minutes you use with them.

## When you reach the daily limit

- **On Free**, only a GitHub-hosted step already in your order takes jobs until midnight UTC. Owners and admins get an [email](/docs/dashboard/alerts). See [Relay limits](/docs/concepts/runner-order#relay-limits).
- **On Paid**, nothing changes for your jobs. If your usage stays well above 25,000 a day, we may get in touch.

## Upgrade or cancel

An owner or admin can upgrade under **Billing › Plan** in the [dashboard](https://app.relayrunner.dev/settings/plan). If your workspace is on a free trial of Paid, choose **Subscribe** there to stay on it. You keep the rest of the trial and pay when it ends, or right away if it ends within two days. To cancel, choose **Manage billing** on the same page. The workspace stays on Paid until the end of the month you've paid for, then goes back to Free. The [terms](/terms) cover payments and refunds.

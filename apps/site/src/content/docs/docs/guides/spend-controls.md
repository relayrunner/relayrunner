---
title: What to do when GitHub Actions minutes run out
description: Check why GitHub stopped a job, find the account that used its included compute and route private jobs to another runner before you reach the limit.
sidebar:
  label: Spend controls
---

If GitHub says you've used 100% of your included Actions minutes, check the billing account that owns the repository. GitHub can keep running paid jobs if the account has a valid payment method and its budgets allow more usage. Otherwise, new jobs that need paid compute can stop.

## Get a blocked job running

1. Open the failed run's summary. If GitHub mentions a failed payment or spending limit, ask the billing owner to check **Billing and licensing** for the account that owns the repo.
2. Check **Metered usage** for Actions and **Budgets and alerts** for a budget that stops usage. Check the payment method too. A failed payment can block a job even when the budget has room.
3. If you accept the extra cost, resolve the payment issue or [adjust the applicable budget](https://docs.github.com/en/billing/how-tos/set-up-budgets). Then rerun the failed jobs. Otherwise, wait for the billing cycle to reset or use another eligible runner.

A standard GitHub-hosted runner in a public repository doesn't use included compute. If a public job stops, check whether it requested a larger runner. For a queued job without a billing error, see [Waiting for a runner](/docs/guides/waiting-for-runner).

If you used your allowance sooner than expected, [find which workflows used more compute](/docs/guides/ci-cost-audit) and check for repeated runs.

**Can I keep running tests without buying more GitHub minutes?** If GitHub still allows workflows and another provider includes compute with your account, [try one portable test job](/docs/guides/multiple-providers). You don't need a machine of your own.

For example, put **GitHub-hosted** first on the **Router** page, then **Blacksmith**, then **Checklane**. Give both providers access to the repo and include all three labels in the relay (add `checklane: checklane-4vcpu` to the guide's example). Connect Blacksmith under **Providers** to track usage. Checklane needs no usage connection.

[Set a minutes limit for each step](/docs/concepts/runner-order#caps). At each limit, new jobs try the next eligible runner. If all three reach their limits, the relay fails and the test job doesn't start.

To avoid overages, use strict minutes limits where available and leave out any uncapped fallback. Check each provider's billing safeguards before you run. Usage readings can lag, so routing limits can't guarantee zero charges. A one-time credit won't renew like a monthly allowance.

You can also [use your own machine for trusted private tests](/docs/guides/laptop-ci).

## Ask an agent to review the workflow

```text
Read https://relayrunner.dev/docs/guides/spend-controls.md.
Distinguish a billing block from an unavailable runner. Propose an
order that uses included compute first and explain what happens if
no machine is free. Flag any path that could still incur charges.
Use read-only evidence. Don't change settings, edit files or start jobs.
```

## Use your included compute first

For a private repo, [connect a machine and route a job](/docs/get-started/quickstart) or [add a runner you already use](/docs/runners/self-hosted#runners-your-org-already-has). Make sure the job can use both that machine and a GitHub-hosted runner. Share the machine if teammates should be able to use it.

On the **Router** page, put these steps in order.

1. **GitHub-hosted** with a minutes limit of 80%.
2. **Self-hosted** for jobs that reach the limit.
3. Optionally, **GitHub-hosted** without a cap if you're willing to pay for overflow when your machines are unavailable.

Leave out the last step to avoid sending overflow back to GitHub. When every matching machine is busy, the job can [wait for a slot](/docs/concepts/routing#when-every-machine-is-busy). If no eligible runner is available, the relay fails and explains why.

A change to the order applies to new routing decisions. If GitHub already refused a routed job, choose **Re-run all jobs** so the relay makes a new decision. **Re-run failed jobs** can reuse the original runner choice. [How routing works](/docs/concepts/routing#re-running-a-job) explains which jobs to rerun.

## Choose a minutes or dollar limit

Open the cap on the **GitHub-hosted** step.

- **Minutes** lets you switch runners early. For example, 80% of a 3,000-minute estimate switches jobs at 2,400 minutes, leaving a buffer for other work. Check [how the Router estimates included minutes](/docs/concepts/runner-order#the-minutes-limit) and choose a [strict limit](/docs/concepts/runner-order#strict-minutes-limits) if you want to skip that step when the usage reading is missing or too old.
- **Dollars** uses GitHub's reported Actions spend for the account this month. It includes other repos and charges for Actions storage beyond the allowance. It can lag by hours. If GitHub won't share billing, a dollar cap lets jobs through.

[GitHub's included compute](https://docs.github.com/en/billing/concepts/product-billing/github-actions) has a dollar value. For example, Team's $18 covers 3,000 standard two-core Linux x64 minutes if nothing else draws on it. A mix of runner types can use that value sooner. Treat the minutes cap as a routing estimate. Use a budget in GitHub to enforce a spending limit.

## Check the next run

Open **Activity** and look at the job's routing decision. If GitHub was skipped, check the account and usage that triggered the skip. In [Usage](/docs/dashboard/usage), look for repos with frequent short jobs or repeated macOS builds. Try [optimized checks](/docs/concepts/optimized-checks) for PR titles or [run macOS jobs on your own Mac](/docs/guides/mac-builds).

You can also [cap a hosted provider](/docs/concepts/runner-order#spend-limits) other than RunsOn. Check its billing reset day and put another eligible step after it if jobs should keep running.

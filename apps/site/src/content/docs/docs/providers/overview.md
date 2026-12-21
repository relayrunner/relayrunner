---
title: Ways to work with RelayRunner
sidebar:
  label: Overview
description: The two ways a runner service can take jobs from RelayRunner, and which one fits you.
---

RelayRunner sends each GitHub Actions job to the first runner in a workspace's [runner order](/docs/concepts/runner-order) that can take it. If you run a runner service, there are two ways to be one of those runners. They differ in who holds the account and who pays you.

- **On the customer's own account.** The customer already uses your service. RelayRunner routes their jobs to your `runs-on` labels, your GitHub App runs them, and you bill the customer as you do today.
- **On demand.** The customer has no account with you. RelayRunner asks for a machine for one job, you start it, and RelayRunner pays you for it. RelayRunner bills the customer. Jobs reach you through the [Provider API](/docs/providers/provider-api), four endpoints you build, or through an [adapter](/docs/providers/adapters), a small file that calls the API you already have.

You can offer one or both. A service that does both shows up once in the dashboard, and each customer picks the path that suits them.

## Side by side

|                           | On the customer's own account                                                             | On demand                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Who has the account**   | The customer, with you.                                                                   | RelayRunner, with you. The customer needs none.                                                    |
| **Who pays you**          | The customer, on your plan, credits and discounts.                                        | RelayRunner, for the usage you report, on terms agreed with you.                                   |
| **How a job reaches you** | The job's `runs-on` gets one of your labels, and your GitHub App picks it up.             | RelayRunner sends a one-job JIT runner config to your API, or your adapter does.                   |
| **What you build**        | Nothing new. Optionally, a read-only usage API so customers see what they paid.           | Four HTTPS endpoints (start, status, cancel and usage), or an adapter for your existing API.       |
| **What you publish**      | Your labels and list prices, in a [version 1 price file](/docs/providers/publish-prices). | Your rates, shapes and billing rules, in a [version 2 price file](/docs/providers/api#price-file). |
| **Who starts the runner** | Your service, when GitHub sends your App the job.                                         | Your service, when RelayRunner calls your API.                                                     |
| **What customers set up** | Install your GitHub App and add your step to their runner order.                          | Add your step to their runner order.                                                               |
| **Dashboard cost**        | An estimate at your list price, or your real bill if they connect a usage token.          | What RelayRunner charges them, from the usage you report.                                          |

## On the customer's own account

This is how every routed service works today, such as Blacksmith or Depot. Nothing changes in how you run jobs or bill.

1. A job's relay asks RelayRunner where to run it.
2. RelayRunner walks the workspace's runner order and picks your step.
3. The relay answers with one of your labels, such as `example-4vcpu-ubuntu-2404`.
4. GitHub sends the job to your GitHub App, which runs it under the customer's account.
5. You bill the customer. If they connect a usage token, the dashboard shows what they actually paid next to the estimate.

To start, [get listed](/docs/providers/get-listed) and [publish your prices](/docs/providers/publish-prices).

## On demand

Here the account with you belongs to RelayRunner, and each job buys one machine from you. Any workspace can add your step the day you go live, and RelayRunner pays you instead of each customer.

1. A job's relay asks RelayRunner where to run it, and RelayRunner picks your step.
2. RelayRunner prices the lease at the cheapest machine in your price file that fits the shape the job needs, registers a one-job runner with GitHub, and calls `POST /runners` with its JIT config and that shape.
3. You answer `202` within 10 seconds and boot a machine that starts the runner.
4. The runner takes the job and runs it. When it ends, you stop the machine.
5. RelayRunner reads the lease's usage from your API and prices it at the machine it picked in step 2.

Each start is a **lease**: one machine for one job, with an id RelayRunner chooses. If you can't take it, you say why, and the job moves to the next step in the customer's order.

To start, read the [Provider API guide](/docs/providers/provider-api). Every field and answer is in the [Provider API reference](/docs/providers/api).

If you already have a public API that starts machines, you can skip building endpoints and [write an adapter](/docs/providers/adapters) instead. It's a TypeScript file in RelayRunner's repository that turns each lease into calls to your API. Leases, pricing and usage work the same way.

## Which one fits

- **Your customers already sign up with you**, and your service already runs jobs through your own GitHub App: list your labels. It takes an email or a pull request, and your billing stays yours.
- **You want jobs from teams that don't have an account with you**, or you sell compute that has no GitHub App of its own: build the Provider API, or write an adapter if you already have an API that starts machines. You get paid by one partner instead of many customers.
- **Both**: list your labels for your own customers and build the Provider API for everyone else. One listing and one price file cover both.

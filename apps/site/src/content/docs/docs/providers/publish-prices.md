---
title: Publish your prices
description: Keep your service's list prices current by hosting a price file on your own site.
---

If you run a runner service, you can publish your list prices in a small JSON file on your own site. A daily check reads it, so a price change reaches everyone's cost estimates within a day, with no pull request.

There's one format for every service, whether customers reach you by `runs-on` label, through the [Provider API](/docs/providers/provider-api), or both. List the prices anyone pays without a plan or discount: users pay your list price.

## The file

Each price is one machine you run and what a minute or a second of it costs. A price has no id: its `shape`, and `tier` when it has one, say which machine it is, so list each one once for a day.

```json
{
  "$schema": "https://relayrunner.dev/schemas/runner-prices.json",
  "version": 2,
  "prices": [
    {
      "labels": ["example-4vcpu-ubuntu-2404", "example-4vcpu-ubuntu-2204"],
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_minute",
      "price_usd": "0.008",
      "shape": { "os": "linux", "arch": "x64", "cpus": 4, "memory_gib": 16 }
    },
    {
      "labels": ["example-4vcpu-ubuntu-2404", "example-4vcpu-ubuntu-2204"],
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_minute",
      "price_usd": "0.009",
      "shape": { "os": "linux", "arch": "x64", "cpus": 4, "memory_gib": 16 },
      "from": "2027-02-01"
    },
    {
      "labels": ["example-spot-4vcpu-ubuntu-2404"],
      "tier": "spot",
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_minute",
      "price_usd": "0.004",
      "shape": { "os": "linux", "arch": "x64", "cpus": 4, "memory_gib": 16 }
    }
  ]
}
```

| Field       | What it holds                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`   | Always `2`.                                                                                                                                                                                                               |
| `labels`    | The `runs-on` labels that run this machine at this price. List every spelling that costs the same, so one price covers them, and each label on one price only. Leave it out for a machine you only lease through the API. |
| `tier`      | Optional. Set it when the machine isn't your standard one of its shape, such as cheaper spot or flex capacity, or a premium line. A Provider API lease is priced at standard machines only.                               |
| `price_usd` | The list price of one `unit` in US dollars, written as a string such as `"0.008"` so it isn't rounded.                                                                                                                    |
| `unit`      | `machine_minute` or `machine_second`. Use the one your pricing page lists, usually a minute.                                                                                                                              |
| `shape`     | The machine: `os`, `arch`, and its `cpus` and `memory_gib`.                                                                                                                                                               |
| `from`      | Optional. The UTC day the price starts, such as `"2027-02-01"`. Leave it out for a price that applies now.                                                                                                                |

The [price file in the API reference](/docs/providers/api#price-file) defines every field, including `basis`, the optional `minimum_seconds` and `increment_seconds` when you bill with a minimum or in steps, and the `api` block. Add the `api` block only if you also take jobs through the Provider API. The prices stay the same either way.

You can announce a change ahead of time by listing the same machine again with the new price and its `from` day. Once that day comes, the dated price takes over from the undated one, so you can remove the old price whenever you like.

The [JSON Schema](https://relayrunner.dev/schemas/runner-prices.json) describes the format, so your editor or CI can check the file before you publish it. A price the check can't use is skipped on its own and the rest of the file still applies. A file that isn't JSON, has a field outside the format at the top level, lists one machine twice for the same day, or puts a label on two prices for the same day is ignored until it's fixed, and your current prices stay as they are.

## How a job finds its price

- **A job on a label** is priced at the machine whose `labels` include it. A label you don't list is priced at your standard machine of the same size and platform, if you list one. Otherwise the job isn't priced, and we let you know.
- **A job that asks for a size** (`os`, `arch`, `cpus`, or `auto`) runs on a label from your file: one of the cheapest standard machine with at least that many vCPUs.
- **A Provider API lease** is priced at the cheapest standard machine whose `shape` fits what the job needs.

Each job is priced at the prices your file listed when it ran.

## Set it up

1. Host the file at `https://<your-domain>/.well-known/runner-prices.json`. Any `https` URL on a domain you control works.
2. Email the URL to [feedback@relayrunner.app](mailto:feedback@relayrunner.app), along with your GitHub organization. A maintainer adds the file and links your organization's workspace to your listing.

From then on the file is the only place you need to change. Your workspace gets a page in the dashboard sidebar where owners and admins can change the file's URL, see when it was last read and why it couldn't be, run the check right away, and edit your listing's summary, setup step and links. If the file stops reading, they get an email.

## When a change applies

The daily check applies your file's prices on their own when each is between half and double the price it replaces. If any price moves further than that, the whole file waits for a maintainer to approve it, and your current prices stay in force until then, so a typo can't reprice everyone's jobs.

## Version 1 (deprecated)

Version 1 files, a list of `rate`, `per` and `usd_per_minute` entries, are still read, so a file you already publish keeps working. New files should use version 2, and we'll ask services on version 1 to move over before it's retired.

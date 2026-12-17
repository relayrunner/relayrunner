---
title: Price file reference
description: Every field of the version 2 price file a Provider API partner publishes, with the values RelayRunner reads today.
---

A provider that takes jobs through the [Provider API](/docs/providers/provider-api) publishes a version 2 price file. It says what machines you run, what each costs, how you bill it, and the Provider API facts RelayRunner needs before it calls you. RelayRunner reads it to pick the machine for a lease, to know what you'll charge before it starts, and to price your usage afterwards.

A service listed on the customer's own account publishes [version 1](/docs/providers/publish-prices) instead. One file is either version 1 or version 2.

The [JSON Schema](https://relayrunner.dev/schemas/runner-prices.json) describes both versions, so your editor or CI can check the file before you publish it.

## Example

```json
{
  "$schema": "https://relayrunner.dev/schemas/runner-prices.json",
  "version": 2,
  "api": {
    "spec_version": "1.0",
    "usage_final_within_seconds": 3600,
    "max_runtime_seconds": 21600
  },
  "prices": [
    {
      "rate": "example-2vcpu-ubuntu-2404",
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_hour",
      "price_usd": "0.24",
      "shape": {
        "os": "linux",
        "arch": "x64",
        "images": ["ubuntu-24.04", "ubuntu-22.04"],
        "cpus": 2,
        "memory_gib": 8
      },
      "minimum_seconds": 60,
      "increment_seconds": 1
    },
    {
      "rate": "example-4vcpu-ubuntu-2404",
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_hour",
      "price_usd": "0.48",
      "shape": {
        "os": "linux",
        "arch": "x64",
        "images": ["ubuntu-24.04", "ubuntu-22.04"],
        "cpus": 4,
        "memory_gib": 16
      },
      "minimum_seconds": 60,
      "increment_seconds": 1
    },
    {
      "rate": "example-4vcpu-ubuntu-2404",
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_hour",
      "price_usd": "0.54",
      "shape": {
        "os": "linux",
        "arch": "x64",
        "images": ["ubuntu-24.04", "ubuntu-22.04"],
        "cpus": 4,
        "memory_gib": 16
      },
      "minimum_seconds": 60,
      "increment_seconds": 1,
      "from": "2027-02-01"
    }
  ]
}
```

A job that asks for 3 vCPUs on Linux x64 runs at `example-4vcpu-ubuntu-2404`, because the 2 vCPU row is too small and the 4 vCPU row is the cheapest one that meets every minimum. It's priced at $0.48 an hour until 1 February 2027, and at $0.54 from then on.

## The file

| Field     | Required | What it holds                                                                       |
| --------- | -------- | ----------------------------------------------------------------------------------- |
| `$schema` | No       | `https://relayrunner.dev/schemas/runner-prices.json`, for your editor.              |
| `version` | Yes      | Always `2`.                                                                         |
| `api`     | Yes      | Your [Provider API facts](#api).                                                    |
| `prices`  | Yes      | A list of [rows](#rows), at least one. Each row prices one item of a rate per unit. |

No other fields are allowed at the top level of the file.

## api

| Field                        | Required | What it holds                                                                                                                                                                                                           |
| ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec_version`               | Yes      | The Provider API minor version you speak, such as `"1.0"`. It has to be `1.` and a number. RelayRunner only sends the request fields of that minor version.                                                             |
| `usage_final_within_seconds` | No       | Your finality deadline: how long after a lease ends its usage turns `final`. 1 to 86400. Left out, it's 3600. A lease whose usage misses it [settles at its bound](/docs/providers/provider-api#what-relayrunner-owes). |
| `max_runtime_seconds`        | No       | The longest lease you run. RelayRunner never asks for more in a start's `max_runtime_seconds`.                                                                                                                          |

RelayRunner ignores fields in `api` it doesn't know, so a later minor version can add some without breaking your file.

## Rows

Each row prices one item of one rate, such as the machine of a 4 vCPU Linux runner, per unit.

| Field               | Required | What it holds                                                                                                                                                                                        |
| ------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rate`              | Yes      | Your id for the rate, such as `example-4vcpu-ubuntu-2404`. You name it in a `202` and in usage lines. A maintainer registers your rate ids when you [go live](/docs/providers/provider-api#go-live). |
| `item`              | Yes      | What the row prices. See [item](#item).                                                                                                                                                              |
| `basis`             | Yes      | How the quantity is counted. See [basis](#basis).                                                                                                                                                    |
| `unit`              | Yes      | What `price_usd` is per. See [unit](#unit).                                                                                                                                                          |
| `price_usd`         | Yes      | The list price of one unit in US dollars, as a decimal string with at most 12 decimals, such as `"0.48"`. A string keeps every digit exact.                                                          |
| `shape`             | Yes      | The machine the rate runs. See [shape](#shape).                                                                                                                                                      |
| `minimum_seconds`   | Yes      | The shortest time you charge for, in whole seconds. 0 or more. RelayRunner routes a row only when it's at most 300.                                                                                  |
| `increment_seconds` | Yes      | The step a charge rounds up to, in whole seconds. 1 or more. RelayRunner routes a row only when it's at most 60.                                                                                     |
| `included`          | No       | Usage included at no charge, with `price_usd` `"0"`. Reserved: RelayRunner doesn't read included usage yet and skips these rows.                                                                     |
| `scope`             | No       | What the charge belongs to. See [scope](#scope). Left out, it's `lease`.                                                                                                                             |
| `from`              | No       | The UTC day the price starts, such as `"2027-02-01"`. Leave it out for a price that applies now.                                                                                                     |

No other fields are allowed in a row.

### item

| Value     | Prices                                      | Routed today |
| --------- | ------------------------------------------- | ------------ |
| `machine` | A whole machine of the row's shape.         | Yes          |
| `cpu`     | A vCPU, for a rate priced per vCPU.         | Yes          |
| `memory`  | A GiB of memory, for a rate priced per GiB. | Not yet      |

RelayRunner picks a lease's machine from `machine` rows, so publish one `machine` row for each machine you offer. The list is open: a minor version can add items, such as disk or network.

### basis

| Value       | Means                                                                   |
| ----------- | ----------------------------------------------------------------------- |
| `fixed`     | One unit per lease, such as a whole machine.                            |
| `allocated` | Per unit allocated to the lease, such as per vCPU or per GiB of memory. |

Both are routed today.

### unit

| Value            | Prices                             | Fits item | Routed today |
| ---------------- | ---------------------------------- | --------- | ------------ |
| `machine_hour`   | One machine for an hour.           | `machine` | Yes          |
| `machine_second` | One machine for a second.          | `machine` | Yes          |
| `vcpu_hour`      | One vCPU for an hour.              | `cpu`     | Yes          |
| `vcpu_second`    | One vCPU for a second.             | `cpu`     | Yes          |
| `gib_hour`       | One GiB for an hour.               | `memory`  | Not yet      |
| `gib_second`     | One GiB for a second.              | `memory`  | Not yet      |
| `gib_month`      | One GiB for a month.               | Storage   | Not yet      |
| `gb`             | One GB transferred.                | Network   | Not yet      |
| `each`           | One of something, such as a start. | Any       | Not yet      |
| `month`          | A month of something.              | Any       | Not yet      |

A unit has to fit its item: a `machine` row priced per `vcpu_hour` is skipped. Usage lines report quantities in seconds, so RelayRunner divides an hour price by 3600.

### shape

The machine the rate runs, named like the `shape` in a [start request](/docs/providers/provider-api#start-a-runner). In a start request, `cpus` and `memory_gib` are minimums. In your price file, they're what the machine has.

| Field        | What it holds                                                                                |
| ------------ | -------------------------------------------------------------------------------------------- |
| `os`         | The operating system: `linux`, `windows` or `macos`.                                         |
| `arch`       | The CPU architecture: `x64` or `arm64`.                                                      |
| `images`     | Every GitHub runner image label the rate offers, such as `["ubuntu-24.04", "ubuntu-22.04"]`. |
| `cpus`       | The machine's vCPUs, a whole number.                                                         |
| `memory_gib` | The machine's memory in GiB.                                                                 |

A row fits a lease when it has the same `os` and `arch`, and at least the `cpus` and `memory_gib` the lease asks for. A row that leaves `cpus` or `memory_gib` out fits any amount. You serve each lease at the cheapest fitting row, and RelayRunner works out the same row before it calls you. When no row fits, RelayRunner doesn't send you the lease.

`os` and `arch` are open lists, like the ones in the start request: a minor version can add values.

### scope

| Value      | Means                                                                    | Routed today |
| ---------- | ------------------------------------------------------------------------ | ------------ |
| `lease`    | The charge belongs to one lease. The default.                            | Yes          |
| `customer` | A standing charge for one customer, such as storage kept between leases. | Not yet      |

## How RelayRunner reads the file

- **Skipped rows.** RelayRunner skips a row it can't use and reads the rest: one with an item, unit, basis or scope it doesn't route yet, an unknown field, a `minimum_seconds` or `increment_seconds` past the routed caps, or a rate id it hasn't registered for you. So you can add rows for things RelayRunner will read later.
- **Rejected files.** The whole file is ignored, and your current prices stay, when it isn't JSON, has a field it doesn't know at the top level, lists one rate twice for the same `from` day, or has no row RelayRunner can use.
- **Dated prices.** List a new price with its `from` day next to the current one. Once that day comes, the dated row takes over, so you can remove the old one whenever you like.
- **Price increases** need a `from` day at least 7 days after RelayRunner first reads them.
- **Big changes.** A change applies on its own when it starts today or later and is between half and double the current price. A bigger jump, or a price for a day that has already passed, waits for a maintainer to approve it, so a typo can't reprice every lease.
- **Which price a lease pays.** Each usage line is priced from its rate's row in force on the UTC day of the lease's `accepted_at`. See [What RelayRunner owes](/docs/providers/provider-api#what-relayrunner-owes).

## Where to host it

Host the file at `https://<your-domain>/.well-known/runner-prices.json`, or any `https` URL on a domain you control, and send the URL when you [go live](/docs/providers/provider-api#go-live). RelayRunner reads it daily, and before it starts a lease.

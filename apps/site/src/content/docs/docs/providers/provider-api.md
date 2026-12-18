---
title: Provider API guide
description: Build the four endpoints that let RelayRunner start your machines on demand, one job at a time.
---

The Provider API is the [on-demand way](/docs/providers/overview#on-demand) to take jobs from RelayRunner. The customer has no account with you: RelayRunner asks your API for a machine for one job, you start it with a one-job GitHub runner, and you invoice RelayRunner monthly. If your customers already have accounts with you, [listing your labels](/docs/providers/get-listed) is the simpler path.

This guide walks through what to build, in the order a job uses it. Every field, answer and error is in the [Provider API reference](/docs/providers/api).

## What you build

Four endpoints under a base URL you choose, such as `https://api.example.com/v1`. RelayRunner calls each path right under it.

| Endpoint                             | What it does                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `POST /runners`                      | Starts a runner for one job.                                                    |
| `GET /runners/{lease_id}`            | Gets a runner's status.                                                         |
| `DELETE /runners/{lease_id}?reason=` | Stops the runner.                                                               |
| `GET /runners/{lease_id}/usage`      | Reports what the runner used, as lines RelayRunner prices from your price file. |

You also publish a version 2 price file, which says what you run, what it costs, and how you bill it.

The same contract is published as machine-readable files you can generate a server or tests from:

- [OpenAPI 3.1 spec](https://relayrunner.dev/schemas/provider-api-v1.openapi.json) for the four endpoints, with an example of each request and answer.
- [Price file JSON Schema](https://relayrunner.dev/schemas/runner-prices.json) for versions 1 and 2 of the price file. The [price file in the API reference](/docs/providers/api#price-file) explains version 2 field by field.

For a working example, [relayrunner/mock-provider](https://github.com/relayrunner/mock-provider) implements the whole contract on Cloudflare Workers and Containers. It's the provider RelayRunner tests against, and it passes the [conformance check](#check-your-implementation).

## How a lease works

Each start is a **lease**: one machine for one job. RelayRunner picks its id, and every call about that runner uses it.

1. **Start.** RelayRunner prices the lease at the cheapest row of your price file that fits the shape the job needs, registers a one-job runner with GitHub, and calls `POST /runners` with its JIT config and that shape. You answer `202` within 10 seconds and boot a machine that fits the shape. The lease is `starting`.
2. **Run.** Your machine starts the runner, which shows online in GitHub within 3 minutes and takes the job. The lease is `running`.
3. **End.** The job finishes and you stop the machine. The lease is `ended`. If RelayRunner no longer needs the runner, it sends a `DELETE` and the lease is `cancelled`. If you couldn't start it, it's `failed`.
4. **Usage.** RelayRunner reads the lease's usage until you mark it `final`, then prices it at the row it picked when it asked.
5. **Invoice.** Each month you invoice RelayRunner for the month's leases, and RelayRunner matches each row against the final usage.

If you can't take a lease, answer with an error. The job moves to the next step in the customer's runner order.

## Conventions

- **Auth.** Every call carries `Authorization: Bearer <key>`, a key you issue to RelayRunner's partner account. Answer `401 unauthenticated` to any other key.
- **Times** are RFC 3339 in UTC, such as `2026-12-16T18:04:11Z`.
- **Quantities and prices** are decimal strings with no sign or exponent and at most 12 decimals, such as `"384"` or `"0.0036"`. Strings keep every digit exact on the way through JSON.
- **Lease ids** are chosen by RelayRunner: `lse-` and a lowercase ULID, such as `lse-01jfb3xq7m9k2c4d6e8g0h1j2k`. Every call about one runner uses its lease id. The start sends it as the `Idempotency-Key` too. Keep each lease id for 24 hours after its lease ends, and keep the lease and its usage readable for 90 days.
- **Customers** are opaque ids, such as `cus-7f2a9c41d0b3e8a51c6f0d92`. Each stands for one RelayRunner workspace and never changes. Use it to separate one customer's caches and limits from another's. The `github` object describes the job for your logs; don't bill or key anything on it. Several leases can share a `workflow_job_id`, such as when a job is re-run.
- **JIT configs** are secrets. Don't log them, don't keep them after the runner starts, and never send them back.
- **Unknown fields.** Answer `400 invalid_request` to a request field you don't know: RelayRunner only sends the fields of the minor version your price file names. In your answers, name any extra fields `x-<your id>-<name>`. RelayRunner ignores fields it doesn't know.

## Build it

### Price file

Publish your rates at `/.well-known/runner-prices.json` in version 2 of the [price file](/docs/providers/publish-prices):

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
      "rate": "example-4vcpu-ubuntu-2404",
      "item": "machine",
      "basis": "fixed",
      "unit": "machine_minute",
      "price_usd": "0.008",
      "shape": {
        "os": "linux",
        "arch": "x64",
        "images": ["ubuntu-24.04"],
        "cpus": 4,
        "memory_gib": 16
      },
      "minimum_seconds": 60
    }
  ]
}
```

- `api` says you take jobs through the Provider API: the minor version you speak, your finality deadline, and the longest lease you run.
- Each row prices one item of a rate per unit, such as a machine-minute, with the machine's shape. Price it in the unit your pricing page uses: `machine_minute` for a price a minute, `machine_second` for a price a second.
- `minimum_seconds` and `increment_seconds` say how you bill. Leave them out to bill per second with no minimum; the example bills at least a minute, then per second. A routed rate's `minimum_seconds` can be at most 300, and its `increment_seconds` at most 60.
- Publish a `machine` row for each machine you offer. RelayRunner prices each lease at the cheapest one that fits its shape, before it asks you.

The [price file in the API reference](/docs/providers/api#price-file) defines every field and lists the values RelayRunner reads today.

### Start a runner

`POST /runners` with `Idempotency-Key: <lease_id>`

```json
{
  "lease_id": "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92",
  "shape": {
    "os": "linux",
    "arch": "x64",
    "image": "ubuntu-24.04",
    "cpus": 4,
    "memory_gib": 8,
    "disk_gib": 14
  },
  "github": {
    "repository": "acme/api",
    "workflow_run_id": 12345678901,
    "run_attempt": 1,
    "workflow_job_id": 34567890123,
    "runner_name": "relayrunner-example-4cpu-a1b2c3d4e5f6",
    "jit_config": "eyJydW5uZXIiOn..."
  },
  "expires_at": "2026-12-16T18:09:11Z",
  "max_runtime_seconds": 3600
}
```

- `cpus`, `memory_gib` and `disk_gib` are minimums: the machine needs at least that many. `image` uses GitHub's label names, such as `ubuntu-24.04`. RelayRunner may leave out `image` and `disk_gib`.
- **Honor the shape and its rate.** RelayRunner maps each job to the cheapest `machine` row of your price file whose shape fits: the same `os` and `arch`, and at least the `cpus` and `memory_gib` asked for. That row's price is what the lease pays. Answering `202` agrees to serve the shape at that rate. You can run it on a bigger machine, but it's still charged at the rate for the shape asked for. If no row fits, answer `422 unsupported`.
- Your image must contain a version of the Actions runner that GitHub still accepts, started with `./run.sh --jitconfig <jit_config>`.
- Start the runner before `expires_at`, or fail the lease with `error.code` `timeout`.
- Stop the machine at `max_runtime_seconds`.

Answer within 10 seconds, before the machine boots:

```json
{
  "lease_id": "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92",
  "status": "starting",
  "provider_ref": "vm-8812",
  "accepted_at": "2026-12-16T18:04:12Z"
}
```

- `202` is the only answer that accepts a lease. Don't name a rate: RelayRunner already priced the lease from your price file when it asked.
- A start repeated with the same body gets the first answer, also while the runner is still starting. A start with the same lease id and another body gets `409 conflict` with `detail_code` `key_reused`. A start for a lease you already cancelled gets `409 conflict` with `detail_code` `lease_cancelled`.
- RelayRunner sends a `DELETE` after every answer but a `202`, except `lease_cancelled`, so a start you half made is stopped.
- The runner must show online in GitHub within 3 minutes of your `202`, or RelayRunner cancels it with `not_online`.

### Get a runner's status

`GET /runners/{lease_id}` returns where the runner is in its lifecycle, from starting to ended, and why it stopped if it did.

```json
{
  "lease_id": "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92",
  "status": "ended",
  "provider_ref": "vm-8812",
  "accepted_at": "2026-12-16T18:04:12Z",
  "started_at": "2026-12-16T18:04:31Z",
  "ended_at": "2026-12-16T18:10:55Z",
  "end_reason": "completed",
  "error": null
}
```

`status` is one of `starting`, `running`, `ended`, `cancelled` or `failed`. `end_reason` is one of `completed`, `max_runtime`, `cancelled`, `expired` or `error`, or `null` while the lease runs.

### Cancel

`DELETE /runners/{lease_id}?reason=not_online`

The reason is one of `not_online`, `not_needed`, `job_cancelled` or `job_taken`. Treat a reason you don't know as `not_needed`.

Answer `200` with the status body. A lease that already ended keeps its status. A lease you've never seen also gets `200` with `status` `cancelled`: remember it, so a start that arrives after its cancel is refused with `lease_cancelled`. Its usage is `final` with no lines. RelayRunner retries a cancel with backoff, from 30 seconds to an hour apart, for 24 hours.

### Usage

`GET /runners/{lease_id}/usage`

```json
{
  "lease_id": "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92",
  "status": "final",
  "as_of": "2026-12-16T18:11:30Z",
  "lines": [
    {
      "item": "machine",
      "quantity": "384",
      "unit": "machine_second",
      "start": "2026-12-16T18:04:31Z",
      "end": "2026-12-16T18:10:55Z"
    }
  ]
}
```

- Each line's `quantity` comes after your minimum and increment. `"0"` is a true zero. A lease where nothing started has no lines.
- `accruing` quantities never go down. Usage turns `final` only once the lease is `ended`, `cancelled` or `failed`, and a final report never changes.
- A line names only what it counts, as an item and a unit. RelayRunner prices it, so don't name a rate.
- RelayRunner reads usage 30 seconds after a lease ends, every 5 minutes for an hour, then hourly until it's final or your finality deadline passes.

## Getting paid

### What RelayRunner owes

- RelayRunner prices a lease when it asks for it, at the cheapest `machine` row of your price file in force that day that fits the lease's shape. The lease keeps that price, even if your file changes before it ends or you ran it on a bigger machine. If no row fits, or your file can't be read, RelayRunner doesn't ask.
- Each `machine` line is priced at that row: `quantity × price_usd` (divided by 60 for a minute price), exact, rounded half-up to a millionth of a dollar once per line. Lines of other items aren't owed yet.
- Any lease where your machine started is billable, including one whose runner never took a job.
- A line is owed up to its bound: `B` seconds, where `B = min(roundup(max(minimum_seconds, T + 120), increment_seconds), roundup(max_runtime_seconds, increment_seconds))`. `T` is the time from `accepted_at` to the job's completion in GitHub, or, for a runner that took no job, to RelayRunner's first `DELETE`.
- When usage misses your finality deadline, the lease settles at its bound, and you can invoice at most that.

### Invoice

Invoice RelayRunner monthly as a CSV. RelayRunner matches columns by header and ignores columns it doesn't know.

```csv
lease_id,customer,scope,item,quantity,unit,amount_usd,period_end
lse-01jfb3xq7m9k2c4d6e8g0h1j2k,cus-7f2a9c41d0b3e8a51c6f0d92,lease,machine,384,machine_second,0.0512,2026-12-31
```

- One row per lease and item, in the UTC month its usage ended.
- A row matches when its quantity equals the final usage and its amount is within $0.000001.
- RelayRunner raises a dispute by lease id within 30 days, and a settled dispute adjusts the next invoice. A partner discount is one invoice-level line.

## Errors

Answer every failure with an error body:

```json
{
  "error": {
    "code": "unavailable",
    "message": "No 4 vCPU machines in us-east right now",
    "outcome": "failed",
    "retry_after_seconds": 30,
    "detail_code": "capacity"
  }
}
```

`outcome` is `failed` when nothing started and nothing will be billed, or `unknown` when something may have started. `detail_code` is your own finer reason, shown to the workspace's owner. Only `unavailable`, `timeout` and `provider_error` count against your health. The [reference](/docs/providers/api) lists every code with its status and an example.

## Check your implementation

Run the conformance check against your own base URL with a test key from your own account:

```sh
PROVIDER_API_KEY=sk_test_… npx @relayrunner/provider-check --base https://api.example.dev
```

It prints a pass or fail line for each rule on this page, with a link to the section a failure comes from, and exits non-zero if any rule fails. Add `--json` to read the report in CI.

- **What it starts.** One runner, with a JIT config no runner can register with, cancelled within seconds. Every other rule uses lease ids that never start. `--no-start` skips that runner too.
- **A real job.** Add `--repo owner/name`, a repo you admin. Run `npx @relayrunner/provider-check init` once and commit what it prints as `.github/workflows/rr-provider-check.yml`. The check mints a one-job runner there with the `gh` CLI, starts it through your API, runs a 20-second job on it, and checks the lease ends `completed` with usage inside the bound.
- **Usage finality.** The check waits for final usage up to your price file's `usage_final_within_seconds` plus two minutes. Change that with `--usage-wait <seconds>`.

The check prints the lease ids it used, so you can find them in your own records.

## Go live

Once the check passes, including a real job with `--repo`, email [feedback@relayrunner.app](mailto:feedback@relayrunner.app) with your base URL, your price file URL and the check's output. A maintainer sets up RelayRunner's partner account with you, runs a job through your API, and then turns on your step for every workspace.

## Versions

Your price file's `api.spec_version` names the version you speak. A new minor version adds optional fields or new values of `item`, `unit`, `basis`, `shape.os`, `shape.arch`, `shape.image`, the cancel reason or `end_reason`, so handle values you don't know. A new lease status, usage status, error code or `outcome` needs a new major version, which you can serve under its own base URL.

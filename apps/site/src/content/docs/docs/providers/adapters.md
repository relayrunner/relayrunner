---
title: Write an adapter
description: Take jobs on demand through the API you already have, with a small adapter that RelayRunner runs, instead of building the Provider API.
---

An adapter is the second way to take jobs [on demand](/docs/providers/overview#on-demand). Like the [Provider API](/docs/providers/provider-api), the customer needs no account with you: RelayRunner asks for one machine per job, and pays for what it used. The difference is who speaks whose API. With the Provider API, you build four endpoints to RelayRunner's spec. With an adapter, you keep the API you already have, and add a small TypeScript file to RelayRunner's repository that calls it.

Pick an adapter when your service already has a public API that starts a machine or sandbox and runs a command on it, and you'd rather not host new endpoints. Pick the Provider API when you have no such API yet, or want to own every line of the integration.

|                            | Provider API                                | Adapter                                                   |
| -------------------------- | ------------------------------------------- | --------------------------------------------------------- |
| **What you build**         | Four HTTPS endpoints to RelayRunner's spec. | One `adapter.ts` that calls your existing API.            |
| **Where the code runs**    | On your servers.                            | Inside RelayRunner, reviewed like RelayRunner's own code. |
| **What RelayRunner holds** | A base URL and an API key.                  | An API key.                                               |
| **Leases, pricing, usage** | The v1 contract.                            | The same v1 contract, as TypeScript types.                |

Either way, the Router and the ledger can't tell the two apart: each start is a [lease](/docs/providers/provider-api#how-a-job-reaches-you) for one machine and one job, priced from your price file, and settled from the usage you report.

A provider can also be a runner cloud that customers reach on [their own accounts](/docs/providers/overview#on-the-customers-own-account) through its labels. Labels and an adapter live side by side in one listing.

## What RelayRunner does, and what the adapter does

Your adapter never touches GitHub or money. The Router picks the job and matches it to your cheapest machine that fits. The API registers a one-job runner with GitHub, holds the lease, watches the job, and prices the usage you report.

The adapter only turns five calls into requests to your API:

| Call      | Does                                                                       | Answers                                                                   |
| --------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `start`   | Asks for a machine that runs the lease's one-job runner, within 10 seconds | Accepted, with your id for the machine, or a refusal                      |
| `status`  | Reads where the lease is                                                   | `starting`, `running`, `ended`, `cancelled`, `failed` or `unknown`        |
| `cancel`  | Ends the lease early, with a reason                                        | `cancelled`, `unknown` when you don't know the lease, or `false` to retry |
| `usage`   | Reads what the lease used                                                  | Usage lines in quantities, or `null` when you can't say yet               |
| `release` | Ends the machine after the job. Optional                                   | `true` once you confirm, or `false` to retry                              |

An adapter gets nothing else from RelayRunner: a `fetch`, a clock, and an account with two fields.

- **`key`** is the API key for RelayRunner's account with you. You issue it and save it in your provider console, so every machine started with it is compute RelayRunner pays for.
- **`customer`** is the RelayRunner workspace behind the lease: an opaque, stable id such as `cus-7f2a9c41d0b3e8a51c6f0d92`. It isn't an account with you. Tag machines with it so you can tell customers apart, and so a fair-use problem can block one workspace instead of all of RelayRunner.

The adapter has no database or Worker bindings, and nowhere to keep state between calls. The [interface](https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts) is the whole contract.

## Where it lives

Every provider has a folder in [`providers/catalog`](https://github.com/relayrunner/relayrunner/tree/main/providers/catalog). An adapter provider's folder holds:

- **`provider.json`**: your name, summary and links. Leave out `routing` if jobs only reach you through the adapter.
- **`prices.json`**: your machines and their prices, in the [version 2 price file](/docs/providers/api#price-file) format. A lease is priced at the cheapest machine here that fits the job's shape.
- **`adapter.ts`**: a default export that implements `ProviderAdapter`.
- **`adapter.test.ts`**: tests for it, against a fake `fetch`.

Running `pnpm --filter @relayrunner/provider-catalog generate` adds the adapter to the list the API loads. Only the API imports adapters, so your code never ships to the dashboard or the site.

## Writing the calls

The two adapters in the catalog today show both kinds of machine:

- [`groundbox/adapter.ts`](https://github.com/relayrunner/relayrunner/blob/main/providers/catalog/groundbox/adapter.ts) starts a one-shot VM that runs one command and is destroyed when it exits.
- [`boat/adapter.ts`](https://github.com/relayrunner/relayrunner/blob/main/providers/catalog/boat/adapter.ts) starts a sandbox that keeps running after the runner exits, so it also has `release`.

A skeleton, for an API that starts a VM with a command:

```ts title="providers/catalog/example/adapter.ts"
import type { AdapterAccount, ProviderAdapter } from "@relayrunner/provider-adapter";

const API = "https://api.example.dev/v1";

const example: ProviderAdapter<AdapterAccount> = {
  async start(ctx, account, lease) {
    const response = await ctx.fetch(`${API}/vms`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${account.key}`,
        "content-type": "application/json",
        // The lease id makes a retried start safe.
        "idempotency-key": lease.leaseId,
      },
      body: JSON.stringify({
        cpus: lease.shape.cpus,
        // The JIT config goes in env, never in the command, which your API may show or store.
        command: 'cd ~/actions-runner && ./run.sh --jitconfig "$JIT_CONFIG"',
        env: { JIT_CONFIG: lease.github.jitConfig },
        labels: { customer: lease.customer, lease: lease.leaseId },
        max_seconds: lease.maxRuntimeSeconds,
      }),
    });
    if (response.status === 201) {
      const vm = (await response.json()) as { id: string; created_at: string };
      return { ok: true, providerRef: vm.id, acceptedAt: vm.created_at };
    }
    return {
      ok: false,
      refusal: {
        code: "unavailable",
        detailCode: null,
        outcome: "failed",
        retryAfterSeconds: null,
      },
      message: `Example answered ${response.status}`,
    };
  },
  async status(ctx, account, leaseId, ref) {
    /* GET the VM, map its state */
  },
  async cancel(ctx, account, leaseId, reason, ref) {
    /* stop the VM */
  },
  async usage(ctx, account, leaseId, ref) {
    /* read its billed seconds */
  },
};

export default example;
```

### start

- **Answer within 10 seconds**, retries included. The pick waits on it, so answer as soon as your API accepts the request, not once the machine boots.
- **Use the lease id as your idempotency key**, if your API has one, so a retry after a timeout can't start two machines.
- **Start GitHub's runner with the JIT config**: `./run.sh --jitconfig <config>`. The config is a secret. Pass it in env or a file, and never log it or keep it after the start.
- **Tag the machine with `lease` and `customer`.** Then `status`, `cancel` and `usage` can find it by the lease id with a label filter, and the adapter keeps nothing.
- **Return your id for the machine as `providerRef`.** It's saved on the lease and passed back as `ref` to every later call.
- **Refuse with a [v1 error code](https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts)** when you can't take the lease, such as `unsupported` with `size_unavailable` for a shape you don't have, or `quota_exceeded` when the account is out of credit. Set `outcome` to `failed` when nothing started, and `unknown` when something might have. A refusal moves the job to the next step in the customer's runner order. Return `refusal: null` only when your API never answered.

### status

Map your machine's state onto five words: `starting` until the runner is up, `running`, then `ended` when the runner exited, `cancelled`, or `failed` when the machine went away or never started. A runner that exits non-zero after a failed job still `ended`: the job ran. Answer `unknown` when you have no machine for the lease, and throw when you can't reach your API.

### cancel

A lease is cancelled when it's no longer needed: the runner didn't come online in time (`not_online`), another runner took the job (`job_taken`, `not_needed`), or the job was cancelled (`job_cancelled`). Answer `cancelled` once your API confirms, `unknown` when you have no machine for the lease, and `false` when you couldn't confirm, so the cancel is tried again.

### usage

Report quantities and leave pricing out. They're priced at the machine the lease was matched to when it started:

```ts
{
  status: "final",
  as_of: "2026-12-16T18:11:02Z",
  lines: [
    { item: "machine", quantity: "384", unit: "machine_second",
      start: "2026-12-16T18:04:31Z", end: "2026-12-16T18:10:55Z" },
  ],
}
```

Usage is `accruing` while the machine runs and `final` once it ended. Bill the way your own billing does, such as from when the command started, and leave out time you don't charge for. Return `null` when you can't say yet.

### release

Leave `release` out if your machine ends when the runner exits. If it keeps running, and billing, until it's stopped, as a sandbox does, implement `release`. It's called once the job finished, and retried for up to a day until it answers `true`. If your API lets the machine stop itself, have it stop when the runner exits too, so billing ends with the job instead of when GitHub's completed webhook arrives.

## Test it

Unit-test the mapping with a fake `fetch`, as [`groundbox/adapter.test.ts`](https://github.com/relayrunner/relayrunner/blob/main/providers/catalog/groundbox/adapter.test.ts) does: the request body for a lease, the JIT config kept out of the command, every error answer's refusal, and the usage lines.

Then run one real lease through your API. `try` registers a one-job runner on a repository you admin, starts it with your adapter, follows its status, reads its usage, and cancels or releases it:

```sh
PROVIDER_KEY=… pnpm --filter @relayrunner/provider-catalog try example \
  --repo your-org/your-repo --cpus 2 --wait 600
```

The runner registers with the label `relayrunner-try`. With `--wait`, push a workflow with `runs-on: relayrunner-try` to the repository within that many seconds, and it runs a real job. It needs `gh` signed in as someone who admins the repository.

Run `pnpm check` from the repo root before you open the pull request.

## Rules for adapter code

Adapters run inside RelayRunner's API, on every customer's jobs, so they're held to the API's standards.

- **Only `fetch`.** Code in `providers/catalog` imports only other `providers/*` packages and npm packages, never `apps/` or `packages/`. A lint rule checks.
- **No state.** Find a lease's machine by its lease id or `providerRef`, never by something the adapter remembered.
- **No secrets in logs or answers.** Keep the JIT config and your API key out of both.
- **Reviewed pull requests.** A maintainer reviews every change to an adapter like a change to the API, and a merge deploys it.

## Go live

1. **Open a pull request** with your catalog folder: `provider.json`, `prices.json`, `adapter.ts` and its tests, and the `try` output from a real job. Add `"hidden": true` to `provider.json`, so you start hidden.
2. **Save the API key.** Once it merges, set up RelayRunner's account with you and save its key in your provider console. The console shows **Adapter** as the mode, and only asks for the key, since the adapter already knows your API's address.
3. **A maintainer runs a job** through the Router and checks its usage and cost, then makes you live for every workspace.

## Next

- [Provider API guide](/docs/providers/provider-api): leases, pricing and usage, which work the same way for an adapter.
- [Provider API reference](/docs/providers/api): every error and the price file, field by field.
- [The adapter interface](https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts) and [the catalog's README](https://github.com/relayrunner/relayrunner/tree/main/providers/catalog#adapters).

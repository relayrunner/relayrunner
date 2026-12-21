---
title: Write an adapter
description: Take GitHub Actions jobs on demand through your own API, with a small adapter that RelayRunner runs.
---

An adapter lets RelayRunner send GitHub Actions jobs to your compute [on demand](/docs/providers/overview#on-demand), through your own API. It's a small TypeScript file in RelayRunner's repository that turns each job into calls to your API: start a machine that runs one GitHub runner, check on it, stop it, and read how long it ran.

Customers never sign up with you. They pay RelayRunner, and RelayRunner holds one account with you and pays for everything started with that account's key, like any other customer of yours.

## How a job runs

1. A customer's workflow queues a job, and their runner order includes you.
2. RelayRunner matches the job to the cheapest machine in your price list that fits it, such as Linux x64 with 4 vCPUs, and registers a one-job runner for it with GitHub. GitHub answers with a JIT (just-in-time) config: a short-lived secret that lets one runner take that one job.
3. The adapter calls your API to start a machine that runs GitHub's runner with that config: `./run.sh --jitconfig <config>`.
4. The runner connects to GitHub, takes the job and runs it. When the job ends, the runner exits and the machine stops.
5. The adapter reads from your API how long the machine ran. RelayRunner prices that at your listed price and settles with you as agreed.

Each start is called a **lease**: one machine for one job, named by a lease id RelayRunner chooses, such as `lse-01jfb3xq7m9k2c4d6e8g0h1j2k`. If you can't take a lease, your API says no, and the job moves on to the next step in the customer's runner order.

## What your API needs

The adapter can only do what your public API allows. To take jobs, the API needs to:

- **Start a machine and run a command on it**, with environment variables or a file to pass the JIT config in. The image needs GitHub's [Actions runner](https://github.com/actions/runner) installed, or the command downloads it first.
- **Answer the start within a few seconds**, before the machine has booted, with an id for the machine.
- **Let a retry be safe**, ideally with an idempotency key, so a start retried after a timeout doesn't start a second machine.
- **Read a machine's state**, so the adapter can tell starting, running and ended apart.
- **Stop or delete a machine.**
- **Report what one machine used**, such as its billed seconds, by machine id.
- **Take labels or metadata on a machine**, such as the lease id and the customer id, and filter by them. This is optional when the start's answer carries the machine id, but it makes cleanup and support much easier.

Machines that shut down when their command exits fit best. A machine that keeps running until it's stopped works too: the adapter stops it when the job is done.

## Who writes it

Either your team or a RelayRunner maintainer can write the adapter. Your API docs and a test key are enough for a maintainer to start one. Every adapter goes through a reviewed pull request in RelayRunner's public repository.

## What the adapter does, and what RelayRunner does

RelayRunner handles GitHub and the money: it picks the job, registers the runner, watches the job, and prices the usage. The adapter only turns five calls into requests to your API:

```ts title="@relayrunner/provider-adapter"
interface ProviderAdapter<Account> {
  /** Start a machine that runs the lease's one-job runner. Answer within 10 seconds. */
  start(ctx: AdapterContext, account: Account, lease: Lease): Promise<StartResult>;
  /** Where the lease is, or "unknown" when you have no machine for it. */
  status(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    ref?: string,
  ): Promise<LeaseStatus | "unknown">;
  /** End the lease early. */
  cancel(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    reason: CancelReason,
    ref?: string,
  ): Promise<CancelResult>;
  /** What the lease used so far, in quantities, or null when you can't say yet. */
  usage(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    ref?: string,
  ): Promise<Usage | null>;
  /** Optional: stop the machine after the job, for machines that outlive their runner. */
  release?(ctx: AdapterContext, account: Account, leaseId: string, ref?: string): Promise<boolean>;
}

interface Lease {
  leaseId: string; // "lse-01jfb3xq7m9k2c4d6e8g0h1j2k"
  customer: string; // "cus-7f2a9c41d0b3e8a51c6f0d92"
  shape: { os: string; arch: string; cpus: number; memoryGib: number };
  github: { repository: string; jitConfig: string };
  expiresAt: string; // don't start the runner after this
  maxRuntimeSeconds: number; // end the machine after this, job or not
}

interface AdapterContext {
  fetch: typeof fetch;
  now(): number;
}
```

`ref` is your id for the machine, from the start's answer.

| Call      | Does                                                                       | Answers                                                                   |
| --------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `start`   | Asks for a machine that runs the lease's one-job runner, within 10 seconds | Accepted, with your id for the machine, or a refusal                      |
| `status`  | Reads where the lease is                                                   | `starting`, `running`, `ended`, `cancelled`, `failed` or `unknown`        |
| `cancel`  | Ends the lease early, with a reason                                        | `cancelled`, `unknown` when you don't know the lease, or `false` to retry |
| `usage`   | Reads what the lease used                                                  | Usage lines in quantities, or `null` when you can't say yet               |
| `release` | Ends the machine after the job. Optional                                   | `true` once you confirm, or `false` to retry                              |

Each call gets a `fetch`, a clock, and an account with two fields:

- **`key`** is the API key for RelayRunner's account with you. Every machine started with it is compute RelayRunner pays for.
- **`customer`** is the RelayRunner customer behind the lease: an opaque, stable id such as `cus-7f2a9c41d0b3e8a51c6f0d92`. It isn't an account with you. Tag machines with it so you can tell customers apart, and so a fair-use problem can block one customer instead of all of RelayRunner.

The adapter can't keep anything between calls, so it finds a lease's machine again by its id or labels. The [interface](https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts) is the whole contract.

## Where it lives

Every provider has a folder in [`providers/catalog`](https://github.com/relayrunner/relayrunner/tree/main/providers/catalog). An adapter provider's folder holds:

- **`provider.json`**: your name, summary and links. Leave out `routing` if jobs only reach you through the adapter.
- **`prices.json`**: your machines and their prices per minute, in the [version 2 price file](/docs/providers/api#price-file) format. A lease is priced at the cheapest machine here that fits the job.
- **`adapter.ts`**: a default export that implements `ProviderAdapter`.
- **`adapter.test.ts`**: tests for it, against a fake `fetch`.

Running `pnpm --filter @relayrunner/provider-catalog generate` adds the adapter to the list the API loads. Only the API imports adapters, so your code never ships to the dashboard or the site.

## Writing the calls

For a complete example, read [`groundbox/adapter.ts`](https://github.com/relayrunner/relayrunner/blob/main/providers/catalog/groundbox/adapter.ts). It starts a one-shot VM that runs one command and is destroyed when it exits.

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

- **Answer within 10 seconds**, retries included. The job waits on it, so answer as soon as your API accepts the request, not once the machine boots.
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

Then run one real lease through your API with a test key. `try` registers a one-job runner on a repository you admin, starts it with your adapter, follows its status, reads its usage, and cancels or releases it:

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
2. **Set up RelayRunner's account with you** and issue its API key. Your team saves the key on your provider page in the RelayRunner dashboard, which a maintainer sets up with you. The page only asks for the key, since the adapter already knows your API's address.
3. **A maintainer runs a job** through RelayRunner and checks its usage and cost, then turns you on for every customer.

Payment terms, such as how and when RelayRunner pays you, are agreed with each provider directly.

## Next

- [Price file reference](/docs/providers/api#price-file): your machines and prices, field by field.
- [The adapter interface](https://github.com/relayrunner/relayrunner/blob/main/providers/adapter/index.ts) and [the catalog's README](https://github.com/relayrunner/relayrunner/tree/main/providers/catalog#adapters).

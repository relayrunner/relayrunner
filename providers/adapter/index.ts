// The interface between RelayRunner's routing and a provider's compute. RelayRunner owns everything
// on the GitHub side and the money: it picks the job, mints the one-job runner, prices and holds the
// lease, watches the job and settles the purchase from the usage the adapter reports
// (apps/api/src/durable-objects/provider-runner.ts). An adapter only turns four calls into the
// provider's own API.
//
// Each adapter calls its own provider's API however that API works; what they share is what they
// hand back. A provider that implements RelayRunner's Provider API v1 (providers/api) writes no
// adapter code: its catalog folder's adapter.ts is the shared one for that spec, providerApiAdapter()
// (provider-api.ts). Either way the lifecycle, the refusals and the
// usage lines are the v1 contract's, so the Router and the ledger can't tell them apart.
//
// An adapter only sees what's in this file: no database, no Worker bindings, nothing from
// apps/api. That's what lets it live in the provider's catalog folder (providers/catalog/<id>/).

/** What an adapter can reach. RelayRunner sets the timeouts; the adapter just calls `fetch`. */
export interface AdapterContext {
  /** The only way to reach your API. Pass an `AbortSignal` to time a call out. */
  fetch: typeof fetch;
  /** The current time in milliseconds, like `Date.now()`. */
  now(): number;
}

/** The machine a lease asks for: at least these cpus and GiB of memory. */
export interface LeaseShape {
  /** `linux`, `macos` or `windows`. */
  os: string;
  /** `x64` or `arm64`. */
  arch: string;
  /** The fewest vCPUs the machine may have. */
  cpus: number;
  /** The least memory the machine may have, in GiB. 0 when the job didn't ask. */
  memoryGib: number;
}

/** One job's lease: what RelayRunner asks a provider to start (the v1 POST /runners body). */
export interface Lease {
  /** `lse-` + a lowercase ULID. Names the lease in every later call; the start's idempotency key. */
  leaseId: string;
  /** The customer (a RelayRunner workspace), opaque and stable per provider. */
  customer: string;
  /** The machine the job needs. */
  shape: LeaseShape;
  /** The job and its runner. Only `jitConfig` is needed to start; the rest is for your logs. */
  github: {
    /** The job's repository, as `owner/name`. */
    repository: string;
    /** The workflow run's id. */
    workflowRunId?: number;
    /** The run's attempt, from 1. */
    runAttempt?: number;
    /** The job's id. */
    workflowJobId?: number;
    /** The name the runner registered with. */
    runnerName?: string;
    /** The one-job runner's config. A secret: never log it or keep it after the start. */
    jitConfig: string;
  };
  /** Don't start the runner after this: the JIT config is only good for a bit. */
  expiresAt: string;
  /** End the machine after this long, job or not. */
  maxRuntimeSeconds: number;
}

/** The v1 contract's error codes: closed, a new one needs a new major version. */
export const ERROR_CODES = [
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "unsupported",
  "quota_exceeded",
  "rate_limited",
  "unavailable",
  "timeout",
  "provider_error",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Why a provider said no. outcome failed: nothing started and nothing is billed; unknown: maybe. */
export interface Refusal {
  /** The v1 error code. */
  code: ErrorCode;
  /** A narrower reason the provider named, such as `lease_cancelled` or `size_unavailable`. */
  detailCode: string | null;
  /** `failed` when nothing started and nothing is billed, `unknown` when something may have. */
  outcome: "failed" | "unknown";
  /**
   * When to try again, for `rate_limited` and `unavailable`. RelayRunner skips the provider until
   * then (30 seconds when null, 10 minutes at most).
   */
  retryAfterSeconds: number | null;
}

export type StartResult =
  | {
      ok: true;
      /** Your id for the machine. It comes back as `ref` on every later call. */
      providerRef: string | null;
      /** When your API accepted the start, as an ISO 8601 time. */
      acceptedAt: string | null;
    }
  | {
      ok: false;
      /** Why you said no, or null when your API never answered, so something may have started. */
      refusal: Refusal | null;
      /** A sentence for people, shown to the customer. */
      message: string;
    };

export type LeaseStatus = "starting" | "running" | "ended" | "cancelled" | "failed";

/** Why RelayRunner ends a lease before its runner ended by itself. */
export type CancelReason = "not_online" | "not_needed" | "job_cancelled" | "job_taken";

/**
 * cancelled: the provider confirmed it (it remembers a lease it never saw, so a late start is
 * refused). unknown: it doesn't know the lease, which may only mean a start not finished yet.
 * false: no confirmation, so RelayRunner tries again.
 */
export type CancelResult = "cancelled" | "unknown" | false;

/** One line of a lease's usage: a quantity of one item's unit, after the provider's minimum. */
export interface UsageLine {
  /** What was used, such as `machine`. */
  item: string;
  /** A decimal string, such as "384". */
  quantity: string;
  /** The quantity's unit, such as `machine_second`. */
  unit: string;
  /** When the use started, as an ISO 8601 time. */
  start?: string | null;
  /** When the use ended, as an ISO 8601 time. */
  end?: string | null;
}

/** Quantities only: RelayRunner prices them at the lease's listed price. */
export interface Usage {
  /** `accruing` while the machine runs, `final` once it ended. A final usage never changes. */
  status: "accruing" | "final";
  /** When the quantities were read, as an ISO 8601 time. */
  as_of?: string;
  /** What the lease used, one line per item. */
  lines: UsageLine[];
}

/**
 * The account an adapter gets when it calls its provider's own API (anything but the Provider API
 * spec): the key the provider saved in its RelayRunner console, and the workspace's opaque id there.
 */
export interface AdapterAccount {
  /** The API key for RelayRunner's account with you. */
  key: string;
  /** The customer behind the lease, the same as the lease's `customer`. */
  customer: string;
}

/**
 * What a provider allows RelayRunner's account, for all customers together. A job that doesn't fit
 * goes to another provider instead of being refused, or left waiting, by the start.
 */
export interface ProviderLimits {
  /** vCPUs at once. */
  vcpus?: number;
  /** Jobs at once, whatever their size. */
  jobs?: number;
  /** Machines started in any hour, ended ones included. */
  startsPerHour?: number;
}

/**
 * A provider's compute, reached with `Account`: whatever credentials the adapter needs, looked up
 * by RelayRunner (from the provider's console, or the workspace's own connection).
 */
export interface ProviderAdapter<Account> {
  /** What RelayRunner's account may use. Left out when the provider has no limit. */
  limits?: ProviderLimits;
  /** Ask for a runner. Answer within the context's budget (10 s): the pick waits on it. */
  start(ctx: AdapterContext, account: Account, lease: Lease): Promise<StartResult>;
  /**
   * Where the lease is, or "unknown" when the provider doesn't know it. Throws when it can't say.
   * `ref` (here and below) is the `providerRef` the start answered with, when it named one.
   */
  status(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    ref?: string,
  ): Promise<LeaseStatus | "unknown">;
  cancel(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    reason: CancelReason,
    ref?: string,
  ): Promise<CancelResult>;
  /** What the lease used so far, or null when the provider can't say yet. */
  usage(
    ctx: AdapterContext,
    account: Account,
    leaseId: string,
    ref?: string,
  ): Promise<Usage | null>;
  /**
   * The lease's job finished: end its machine. Only for a provider whose machine outlives the runner
   * (a sandbox that keeps billing until it's stopped); one that ends the machine when the runner
   * exits leaves this out. True once the provider confirms, false to have RelayRunner try again.
   */
  release?(ctx: AdapterContext, account: Account, leaseId: string, ref?: string): Promise<boolean>;
}

/** The provider already cancelled the lease itself, so no cancel needs to follow a refusal. */
export const leaseCancelled = (result: StartResult) =>
  !result.ok &&
  result.refusal?.code === "conflict" &&
  result.refusal.detailCode === "lease_cancelled";

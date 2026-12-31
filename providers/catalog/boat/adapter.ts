// Boat starts compute as sandboxes (https://docs.boat.dev/api/v1). A sandbox created with `ci: true`
// runs on the machines Boat's own `runs-on: boat` jobs use, billed at the CI rate, and Boat's docs
// name it for running "your own runner" (https://docs.boat.dev/ci#ci-sandboxes-from-the-api). The
// sandbox's setup script installs GitHub's runner when the image has none and runs it with the
// lease's JIT config, so the machine takes the one job.
//
// Unlike a one-shot VM, a sandbox keeps running (and billing) after the runner exits, until it's
// stopped or its ttlSeconds runs out. So the adapter has release(): RelayRunner calls it when the
// job finished, and it stops the sandbox. A CI sandbox keeps no snapshot, so a stop erases its disk.
//
// Boat names a sandbox by its own id and RelayRunner names it by the lease id. Each sandbox carries
// a `lease` label, so status, cancel, release and usage find it with a label filter and the adapter
// keeps nothing. Boat's terms (TOS-8) bar end users' sandboxes from holding the account's secrets or
// acting on the account, so a sandbox gets nothing of the account's: it starts in the account's
// `relayrunner-ci` environment, which passes only the sandbox's own key (it reaches that one sandbox
// and can't create, delete or see anything else), or with `noEnv` where that environment is missing.
// With that key the setup script stops the sandbox as soon as the runner exits, so billing ends
// about a second after the job instead of when GitHub's completed webhook reaches us; release()
// stays as the backstop.
//
// Reference: https://docs.boat.dev/api/v1. Every call needs a key starting `boat_`; the `ci` preset
// creates, reads and stops sandboxes.
import type {
  AdapterAccount,
  AdapterContext,
  CancelResult,
  ErrorCode,
  Lease,
  LeaseShape,
  LeaseStatus,
  ProviderAdapter,
  Refusal,
  StartResult,
  Usage,
} from "@relayrunner/provider-adapter";

/** The Boat key the provider console holds (a `boat_` key), and the workspace's customer id. */
type BoatAccount = AdapterAccount;

export const BOAT_API = "https://boat.dev/api/v1";

// Answer a start within this long: the pick waits on it. One try, since failFast answers in about
// 1.5 s, and the Idempotency-Key makes a later start with the same lease safe.
export const START_BUDGET_MS = 10_000;
const READ_TIMEOUT_MS = 10_000;
// A CI sandbox lives at most 6 hours.
const MAX_SECONDS = 21_600;

export type SandboxType = "small" | "default" | "large" | "xlarge";

/** Boat's sizes, smallest first: vCPUs and GiB of memory. Linux x64 only. */
export const SIZES: readonly {
  type: SandboxType;
  cpus: number;
  memoryGib: number;
}[] = [
  { type: "small", cpus: 2, memoryGib: 4 },
  { type: "default", cpus: 4, memoryGib: 8 },
  { type: "large", cpus: 8, memoryGib: 16 },
  { type: "xlarge", cpus: 16, memoryGib: 32 },
];

/** The smallest size with at least the lease's cpus, or null when Boat has no machine that fits. */
export function sizeFor(shape: LeaseShape): SandboxType | null {
  if (shape.os.toLowerCase() !== "linux" || shape.arch.toLowerCase() !== "x64") return null;
  return SIZES.find((size) => size.cpus >= shape.cpus)?.type ?? null;
}

// Runs as the sandbox's `user`, with the sandbox's env (so $JIT_CONFIG). The runner is installed only
// when the image has none: the latest release's tag comes from github.com's redirect, not the API,
// so it doesn't spend GitHub's per-IP API quota. The runner's own exit (a failed job included) ends
// the script cleanly; only a failed install fails it, so `failed` means the runner never ran. Then
// the sandbox stops itself with Boat's CLI and its own key (present only in ENVIRONMENT): a stopped
// CI sandbox is deleted, which status() reads as ended.
export const SETUP_SCRIPT = `set -euo pipefail
dir="$HOME/actions-runner"
if [ ! -x "$dir/run.sh" ]; then
  tag=$(curl -fsSI https://github.com/actions/runner/releases/latest | tr -d '\\r' | awk -F/ 'tolower($1) ~ /^location:/ {print $NF}')
  mkdir -p "$dir"
  curl -fsSL "https://github.com/actions/runner/releases/download/$tag/actions-runner-linux-x64-\${tag#v}.tar.gz" | tar xz -C "$dir"
  ldconfig -p | grep -q libicu || sudo "$dir/bin/installdependencies.sh" >/dev/null
fi
cd "$dir"
./run.sh --jitconfig "$JIT_CONFIG" || true
boat=$(command -v boat || echo "$HOME/.ascii/boat")
if [ -x "$boat" ] && [ -f "$HOME/.config/ascii/boat/config.json" ]; then
  "$boat" stop "$BOAT_ID" >/dev/null 2>&1 || true
fi
`;

/**
 * The Boat environment a sandbox starts in. The operator creates it once per Boat account with every
 * pass switch off but the sandbox's own key: safeForThirdParties false, passGithub, passSecrets and
 * passAgentsCredentials false, passSandboxCredentials true.
 */
export const ENVIRONMENT = "relayrunner-ci";

/** The body of POST /sandboxes for a lease, or null when Boat has no machine that fits. */
export function sandboxBody(lease: Lease) {
  const type = sizeFor(lease.shape);
  if (!type) return null;
  return {
    ci: true,
    type,
    name: lease.leaseId,
    labels: { customer: lease.customer, lease: lease.leaseId },
    env: { JIT_CONFIG: lease.github.jitConfig },
    environment: ENVIRONMENT,
    // Boat keeps no command output or metrics for the sandbox: customers' job logs stay with GitHub.
    monitoring: false,
    // No ready machine answers 503 in about 1.5 s, so the Router moves on instead of waiting.
    failFast: true,
    setupScript: SETUP_SCRIPT,
    ttlSeconds: Math.min(MAX_SECONDS, Math.max(60, lease.maxRuntimeSeconds)),
  };
}

/** A sandbox, as Boat answers it (the fields the adapter reads). */
export interface Sandbox {
  id: string;
  state: string;
  error?: string | null;
  setupStatus?: "pending" | "running" | "done" | "failed" | null;
  createdAt?: string | null;
}

const isSandbox = (body: unknown): body is Sandbox =>
  typeof (body as Sandbox | null)?.id === "string" &&
  typeof (body as Sandbox | null)?.state === "string";

const STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);
const UP = new Set(["ready", "idle", "running"]);
const STOPPED = new Set(["archiving", "archived"]);

/** Where a sandbox is, in the v1 contract's words. */
export function leaseStatus(sandbox: Sandbox): LeaseStatus {
  if (STARTING.has(sandbox.state)) return "starting";
  // `cancelled`: a create that could not get a machine. `error`: the sandbox failed.
  if (sandbox.state === "error" || sandbox.state === "cancelled") return "failed";
  const setup = sandbox.setupStatus ?? null;
  if (UP.has(sandbox.state)) {
    if (setup === "done") return "ended";
    if (setup === "failed") return "failed";
    return setup === "running" ? "running" : "starting";
  }
  if (STOPPED.has(sandbox.state)) return setup === "done" ? "ended" : "cancelled";
  return "running";
}

/** The code in a Boat error answer: `error` is a string, or an object with `code`, or `code`. */
function errorCode(body: unknown): string | null {
  const b = body as { error?: unknown; code?: unknown } | null;
  if (typeof b?.error === "string") return b.error;
  const nested = (b?.error as { code?: unknown } | undefined)?.code;
  if (typeof nested === "string") return nested;
  return typeof b?.code === "string" ? b.code : null;
}

// Answers that mean the account can't start this, however long we wait: its plan, its wallet or
// its caps.
const ACCOUNT_LIMITS = new Set([
  "machine_class_plan_required",
  "plan_required",
  "ci_needs_plan",
  "trial_machine_class_not_allowed",
  "trial_compute_limit_reached",
  "team_member_cap_reached",
]);

/** The v1 error a Boat error answer means. */
export function boatError(status: number, body: unknown, retryAfter: string | null): Refusal {
  const code = errorCode(body);
  const b = body as {
    retryAfterSeconds?: unknown;
    retryAfter?: unknown;
  } | null;
  const fromBody = [b?.retryAfterSeconds, b?.retryAfter].find(
    (v): v is number => typeof v === "number" && v >= 0,
  );
  const header = retryAfter === null ? Number.NaN : Number(retryAfter);
  const retryAfterSeconds = fromBody ?? (Number.isFinite(header) && header >= 0 ? header : null);
  const of = (v1: ErrorCode, outcome: Refusal["outcome"] = "failed"): Refusal => ({
    code: v1,
    detailCode: code,
    outcome,
    retryAfterSeconds,
  });
  if (code && ACCOUNT_LIMITS.has(code)) return of("quota_exceeded");
  if (status === 400) return of("invalid_request");
  if (status === 401) return of("unauthenticated");
  // billing_required: the included time is used and the wallet is empty, or there's no plan.
  if (status === 402) return of("quota_exceeded");
  if (status === 403) return of("forbidden");
  if (status === 404) return of("not_found");
  // idempotency_in_progress: the first create with this key is still running.
  if (status === 409)
    return of("conflict", code === "idempotency_in_progress" ? "unknown" : "failed");
  // rate_limited: a start limit is full (the start didn't run and doesn't queue), or the IP limit.
  // limit_reached / member_limit_reached: the sandboxes running at once are at the plan's (or the
  // owner's) cap, until one ends. Both are full for now, not refused for good.
  if (status === 429) return of("rate_limited");
  // no_ready_machine: nothing created, billed or counted.
  if (status === 503) return of("unavailable", code === "no_ready_machine" ? "failed" : "unknown");
  if (status === 504) return of("timeout", "unknown");
  return of("provider_error", "unknown");
}

async function call(
  ctx: AdapterContext,
  account: BoatAccount,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; idempotencyKey?: string; timeoutMs: number },
) {
  // Not AbortSignal.timeout: its timer can't be cancelled, so it would keep the caller awake.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    options.timeoutMs,
  );
  try {
    const response = await ctx.fetch(`${BOAT_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${account.key}`,
        accept: "application/json",
        ...(options.body !== undefined && {
          "content-type": "application/json",
        }),
        ...(options.idempotencyKey && {
          "idempotency-key": options.idempotencyKey,
        }),
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return {
      status: response.status,
      body,
      retryAfter: response.headers.get("retry-after"),
    };
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The sandbox RelayRunner started for a lease, by its lease label, or null. Throws on errors. */
async function listSandbox(ctx: AdapterContext, account: BoatAccount, leaseId: string) {
  const query = `label=${encodeURIComponent(`lease=${leaseId}`)}&limit=1`;
  const { status, body } = await call(ctx, account, "GET", `/sandboxes?${query}`, {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (status !== 200) throw new Error(`Boat answered ${status} to a sandbox lookup`);
  const first = (body as { sandboxes?: unknown[] } | null)?.sandboxes?.[0];
  return isSandbox(first) ? first : null;
}

/** A sandbox by its id, or "deleted" once Boat no longer has it. Throws on errors. */
async function getSandbox(ctx: AdapterContext, account: BoatAccount, id: string) {
  const { status, body } = await call(ctx, account, "GET", `/sandboxes/${encodeURIComponent(id)}`, {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (status === 404) return "deleted" as const;
  if (status !== 200) throw new Error(`Boat answered ${status} to a sandbox read`);
  const sandbox = (body as { sandbox?: unknown } | null)?.sandbox ?? body;
  if (!isSandbox(sandbox)) throw new Error("Boat answered without a sandbox");
  return sandbox;
}

/**
 * The lease's sandbox: by the id its start answered with (`ref`), else by its lease label. Stopping
 * a CI sandbox deletes it, and a deleted one is gone from the list and from GET by id, so with a ref
 * it reads "deleted"; without one it reads null, the same as a sandbox never made. Throws on errors.
 */
function findSandbox(ctx: AdapterContext, account: BoatAccount, leaseId: string, ref?: string) {
  return ref ? getSandbox(ctx, account, ref) : listSandbox(ctx, account, leaseId);
}

/** GET /sandboxes/{id}/usage, the fields the adapter reads. */
export interface SandboxUsage {
  sandboxType: SandboxType;
  /** Machine-seconds with the size's multiplier applied: 10 minutes of `large` reads 1200. */
  seconds: number;
  billingMultiplier: number;
  since: string;
  until: string;
  /** The meter is still moving. */
  running: boolean;
  /** When Boat deleted the sandbox (a stopped CI sandbox is deleted), with `include=deletedAt`. */
  deletedAt?: string | null;
}

/**
 * What a sandbox used: one machine line, in the sandbox's own seconds. Boat's figure is in seconds of
 * a `default` sandbox at the sandbox rate, so its multiplier carries both the size and the CI rate (a
 * `small` CI sandbox reads about 2.92); dividing by it gives the seconds the machine ran, which
 * RelayRunner prices per size. Final once the sandbox stopped (or was deleted) and its meter did;
 * `sandbox` is null when the meter alone was read.
 */
export function sandboxUsage(sandbox: Sandbox | null, usage: SandboxUsage, now: number): Usage {
  const stopped =
    !!usage.deletedAt || (!!sandbox && !UP.has(sandbox.state) && !STARTING.has(sandbox.state));
  const final = !usage.running && stopped;
  const multiplier = usage.billingMultiplier > 0 ? usage.billingMultiplier : 1;
  const seconds = Math.max(0, Math.ceil(usage.seconds / multiplier - 1e-9));
  return {
    status: final ? "final" : "accruing",
    as_of: new Date(now).toISOString(),
    lines:
      seconds > 0
        ? [
            {
              item: "machine",
              quantity: String(seconds),
              unit: "machine_second",
              start: usage.since,
              end: final ? usage.until : null,
            },
          ]
        : [],
  };
}

/** Stops a sandbox: true once Boat took the stop (or it was already stopped). */
async function stopSandbox(ctx: AdapterContext, account: BoatAccount, id: string) {
  const { status } = await call(ctx, account, "POST", `/sandboxes/${encodeURIComponent(id)}/stop`, {
    body: {},
    timeoutMs: READ_TIMEOUT_MS,
  });
  return status;
}

/** Finds the lease's sandbox and stops it. */
async function stopLease(
  ctx: AdapterContext,
  account: BoatAccount,
  leaseId: string,
  ref?: string,
): Promise<CancelResult> {
  const sandbox = await findSandbox(ctx, account, leaseId, ref).catch(() => undefined);
  if (sandbox === undefined) return false;
  if (sandbox === null) return "unknown";
  // Deleted, stopped, failed, or never given a machine: nothing runs.
  if (sandbox === "deleted" || (!UP.has(sandbox.state) && !STARTING.has(sandbox.state)))
    return "cancelled";
  const status = await stopSandbox(ctx, account, sandbox.id).catch(() => null);
  if (status === 200 || status === 202) return "cancelled";
  // Deleted between the read and the stop: it existed, so it's gone, not unknown.
  if (status === 404) return ref ? "cancelled" : "unknown";
  return false;
}

const boatAdapter: ProviderAdapter<BoatAccount> = {
  // The $20 plan's starts, which a `ci: true` sandbox counts as. Past it each start costs extra or
  // is refused. https://docs.boat.dev/limits
  limits: { startsPerHour: 60 },
  // POST /sandboxes with the lease id as the Idempotency-Key: a retry never makes a second sandbox
  // or spends a second start.
  async start(ctx, account, lease): Promise<StartResult> {
    const body = sandboxBody(lease);
    if (!body)
      return {
        ok: false,
        refusal: {
          code: "unsupported",
          detailCode: "size_unavailable",
          outcome: "failed",
          retryAfterSeconds: null,
        },
        message: `Boat has no ${lease.shape.os}/${lease.shape.arch} machine with ${lease.shape.cpus} vCPUs`,
      };
    try {
      let answer = await call(ctx, account, "POST", "/sandboxes", {
        body,
        idempotencyKey: lease.leaseId,
        timeoutMs: START_BUDGET_MS,
      });
      // An account without the environment: start with nothing of the account's, as before, and
      // leave the stop to release().
      if (answer.status === 400 && errorCode(answer.body) === "unknown_environment") {
        const { environment: _, ...rest } = body;
        answer = await call(ctx, account, "POST", "/sandboxes", {
          body: { ...rest, noEnv: true },
          idempotencyKey: `${lease.leaseId}-noenv`,
          timeoutMs: START_BUDGET_MS,
        });
      }
      if (answer.status === 200 || answer.status === 201 || answer.status === 202) {
        const sandbox = (answer.body as { sandbox?: unknown } | null)?.sandbox;
        if (!isSandbox(sandbox))
          return {
            ok: false,
            refusal: null,
            message: "Boat answered without a sandbox",
          };
        return {
          ok: true,
          providerRef: sandbox.id,
          acceptedAt: sandbox.createdAt ?? null,
        };
      }
      const refusal = boatError(answer.status, answer.body, answer.retryAfter);
      return {
        ok: false,
        refusal,
        message: `Boat answered ${answer.status} (${refusal.detailCode ?? refusal.code})`,
      };
    } catch (error) {
      return {
        ok: false,
        refusal: null,
        message: `no answer from Boat in ${START_BUDGET_MS / 1000} s: ${errorText(error)}`,
      };
    }
  },

  async status(ctx, account, leaseId, ref) {
    const sandbox = await findSandbox(ctx, account, leaseId, ref);
    // A sandbox it started and Boat since deleted: its machine is gone.
    if (sandbox === "deleted") return "ended";
    return sandbox ? leaseStatus(sandbox) : "unknown";
  },

  // Stopping a sandbox that's already stopped answers 200 and changes nothing. A cancel that beats
  // a slow create finds nothing ("unknown") and RelayRunner tries again.
  cancel: (ctx, account, leaseId, _reason, ref) => stopLease(ctx, account, leaseId, ref),

  async release(ctx, account, leaseId, ref) {
    const result = await stopLease(ctx, account, leaseId, ref);
    // No sandbox: nothing left to stop.
    return result === "cancelled" || result === "unknown";
  },

  // The meter answers by id for 30 days, also after Boat deleted the sandbox, so a lease with a ref
  // reads it directly; one without (an older lease) finds its sandbox by label while it's listed.
  async usage(ctx, account, leaseId, ref) {
    let sandbox: Sandbox | null = null;
    let id = ref;
    if (!id) {
      sandbox = await listSandbox(ctx, account, leaseId).catch(() => null);
      if (!sandbox) return null;
      id = sandbox.id;
    }
    const { status, body } = await call(
      ctx,
      account,
      "GET",
      `/sandboxes/${encodeURIComponent(id)}/usage?include=deletedAt`,
      { timeoutMs: READ_TIMEOUT_MS },
    ).catch(() => ({ status: 0, body: null }));
    const usage = body as SandboxUsage | null;
    if (status !== 200 || typeof usage?.seconds !== "number") return null;
    // A stopped meter on a sandbox not deleted yet: its state says whether it stopped for good.
    if (!sandbox && !usage.running && !usage.deletedAt) {
      const read = await getSandbox(ctx, account, id).catch(() => null);
      if (read === null) return sandboxUsage(null, usage, ctx.now());
      if (read === "deleted")
        return sandboxUsage(
          null,
          { ...usage, deletedAt: new Date(ctx.now()).toISOString() },
          ctx.now(),
        );
      sandbox = read;
    }
    return sandboxUsage(sandbox, usage, ctx.now());
  },
};

export default boatAdapter;

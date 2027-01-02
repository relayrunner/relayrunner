// Groundbox starts compute through its own Runners API (https://groundbox.dev/docs/ci/runners-api),
// not RelayRunner's Provider API: a fresh VM boots from the image Groundbox's CI jobs use, runs one
// command and is destroyed when it exits. The command is GitHub's runner with the lease's JIT
// config, the pattern Groundbox's docs show, so the machine takes the one job and is gone.
//
// Groundbox names a runner by its own id, and RelayRunner names it by the lease id. Each runner
// carries a `lease` label, so status, cancel and usage find it with a label filter and the adapter
// keeps nothing.
//
// Reference: https://groundbox.dev/docs/api/runners. Every call needs a key starting `gbx_`;
// creating and canceling need the ci:write scope, reading needs ci:read.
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

/** The Groundbox key the provider console holds (a `gbx_` key), and the workspace's customer id. */
type GroundboxAccount = AdapterAccount;

export const GROUNDBOX_API = "https://api.groundbox.dev/v1";

// Answer a start within this long, a retry included: the pick waits on it.
export const START_BUDGET_MS = 10_000;
// The first try gets this much of it, so a try that times out still leaves time for the retry. A
// simple split for now: worth revisiting with real answer times (or a shared retry policy for every
// adapter) once Groundbox takes real jobs.
const FIRST_TRY_MS = 6_000;
const READ_TIMEOUT_MS = 10_000;
// Groundbox takes max_seconds from 60 to 21,600 (6 hours).
const MIN_SECONDS = 60;
const MAX_SECONDS = 21_600;

type Platform = "linux" | "arm64" | "macos" | "windows";

/** The vCPU sizes each platform has, smallest first. */
export const SIZES: Record<Platform, readonly number[]> = {
  linux: [2, 4, 8, 16, 32],
  arm64: [2, 4, 8, 16, 32],
  windows: [2, 4, 8, 16],
  macos: [6, 12],
};

// GitHub's runner is installed on every image. $JIT_CONFIG is read on the machine, from env: the
// command is stored and shown in every answer, so the config never goes in it.
const UNIX_COMMAND = 'cd ~/actions-runner && ./run.sh --jitconfig "$JIT_CONFIG"';
const WINDOWS_COMMAND = "cd C:\\actions-runner; .\\run.cmd --jitconfig $env:JIT_CONFIG";

/** Groundbox's platform for a lease's os and arch, or null when it has none. */
export function platformOf(shape: Pick<LeaseShape, "os" | "arch">): Platform | null {
  const os = shape.os.toLowerCase();
  const arch = shape.arch.toLowerCase();
  if (os === "linux") return arch === "x64" ? "linux" : arch === "arm64" ? "arm64" : null;
  if (os === "macos") return arch === "arm64" ? "macos" : null;
  if (os === "windows") return arch === "x64" ? "windows" : null;
  return null;
}

/** The smallest size of the platform with at least `cpus` vCPUs, or null when none is that big. */
export const sizeFor = (platform: Platform, cpus: number) =>
  SIZES[platform].find((size) => size >= cpus) ?? null;

/** The body of POST /ci/runners for a lease, or null when Groundbox has no machine that fits. */
export function runnerBody(lease: Lease) {
  const platform = platformOf(lease.shape);
  const vcpus = platform && sizeFor(platform, lease.shape.cpus);
  if (!platform || !vcpus) return null;
  return {
    platform,
    vcpus,
    command: platform === "windows" ? WINDOWS_COMMAND : UNIX_COMMAND,
    env: { JIT_CONFIG: lease.github.jitConfig },
    // `customer` is the label Groundbox asks resellers to set, so a fair-use problem blocks one
    // workspace and not the rest.
    labels: { customer: lease.customer, lease: lease.leaseId },
    max_seconds: Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, lease.maxRuntimeSeconds)),
  };
}

/** A runner, as Groundbox answers it (the fields the adapter reads). */
export interface CiRunner {
  id: string;
  status: "queued" | "starting" | "running" | "completed" | "failed" | "canceled" | "timed_out";
  held_reason: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  end_reason: string | null;
}

const isRunner = (body: unknown): body is CiRunner =>
  typeof (body as CiRunner | null)?.id === "string" &&
  typeof (body as CiRunner | null)?.status === "string";

// Holds that won't clear by waiting for a machine: the team's money or standing. A runner queued
// behind one of these would sit for up to a day, so the start is refused and the runner cancelled.
// Waiting for capacity (no_capacity, concurrency_limit and the like) is a normal queue.
const ACCOUNT_HOLDS = new Set([
  "out_of_credit",
  "spend_cap",
  "team_held",
  "free_plan_paused",
  "free_minutes_used",
  "runner_size_needs_paid_plan",
]);

/** A queued runner's hold that refuses the start, or null when it may still start. */
export const accountHold = (runner: CiRunner) =>
  runner.status === "queued" && runner.held_reason && ACCOUNT_HOLDS.has(runner.held_reason)
    ? runner.held_reason
    : null;

/** The v1 error a Groundbox error answer means. */
export function groundboxError(status: number, body: unknown, retryAfter: string | null): Refusal {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  const code = typeof error?.code === "string" ? error.code : null;
  const details = error?.details as Record<string, unknown> | undefined;
  const reason = typeof details?.reason === "string" ? details.reason : null;
  const retryBody = details?.retry_after_s;
  const retryHeader = retryAfter === null ? Number.NaN : Number(retryAfter);
  const retryAfterSeconds =
    typeof retryBody === "number" && retryBody >= 0
      ? retryBody
      : Number.isFinite(retryHeader) && retryHeader >= 0
        ? retryHeader
        : null;
  const of = (v1: ErrorCode, outcome: Refusal["outcome"] = "failed"): Refusal => ({
    code: v1,
    detailCode: reason ?? code,
    outcome,
    retryAfterSeconds,
  });
  // Groundbox: "A 4xx starts nothing and costs nothing."
  if (status === 400) return of("invalid_request");
  if (status === 401) return of("unauthenticated");
  if (status === 402) return of("quota_exceeded");
  if (status === 403) return of(code === "missing_scope" ? "unauthenticated" : "forbidden");
  if (status === 404) return of("not_found");
  // conflict: the first request with this key is still running, so something may have started.
  if (status === 409) return of("conflict", code === "conflict" ? "unknown" : "failed");
  if (status === 429) return of(code === "concurrency_limit" ? "quota_exceeded" : "rate_limited");
  if (status === 503) return of("unavailable", "unknown");
  if (status === 504) return of("timeout", "unknown");
  return of("provider_error", "unknown");
}

async function call(
  ctx: AdapterContext,
  account: GroundboxAccount,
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
    const response = await ctx.fetch(`${GROUNDBOX_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${account.key}`,
        accept: "application/json",
        ...(options.body !== undefined && { "content-type": "application/json" }),
        ...(options.idempotencyKey && { "idempotency-key": options.idempotencyKey }),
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
    return { status: response.status, body, retryAfter: response.headers.get("retry-after") };
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The runner RelayRunner started for a lease, or null when Groundbox has none. Throws on errors. */
async function findRunner(ctx: AdapterContext, account: GroundboxAccount, leaseId: string) {
  const query = `labels%5Blease%5D=${encodeURIComponent(leaseId)}&limit=1`;
  const { status, body } = await call(ctx, account, "GET", `/ci/runners?${query}`, {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (status !== 200) throw new Error(`Groundbox answered ${status} to a runner lookup`);
  const first = (body as { data?: unknown[] } | null)?.data?.[0];
  return isRunner(first) ? first : null;
}

/** Where a runner is, in the v1 contract's words. */
export function leaseStatus(runner: CiRunner): LeaseStatus {
  switch (runner.status) {
    case "queued":
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "canceled":
      return "cancelled";
    case "completed":
    case "timed_out":
      return "ended";
    case "failed":
      // The command exited non-zero (GitHub's runner does that after a failed job too, but the job
      // ran) versus the machine going away or never starting.
      return runner.end_reason === "exited" ? "ended" : "failed";
  }
}

const ENDED = new Set<CiRunner["status"]>(["completed", "failed", "canceled", "timed_out"]);

/**
 * What a runner used: one machine line, in seconds from the command's start (Groundbox bills from
 * there; waiting and booting are free) to its end, or to now while it runs. Final once it ended.
 * None for a machine Groundbox lost mid-job, which it doesn't bill.
 */
export function runnerUsage(runner: CiRunner, now: number): Usage {
  const ended = ENDED.has(runner.status);
  if (runner.end_reason === "worker_lost")
    return { status: "final", as_of: new Date(now).toISOString(), lines: [] };
  const start = runner.started_at ? Date.parse(runner.started_at) : Number.NaN;
  const end = runner.finished_at ? Date.parse(runner.finished_at) : ended ? start : now;
  const seconds =
    Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, Math.ceil((end - start) / 1000))
      : 0;
  return {
    status: ended ? "final" : "accruing",
    as_of: new Date(now).toISOString(),
    lines:
      seconds > 0
        ? [
            {
              item: "machine",
              quantity: String(seconds),
              unit: "machine_second",
              start: runner.started_at,
              end: runner.finished_at,
            },
          ]
        : [],
  };
}

async function cancelRunner(ctx: AdapterContext, account: GroundboxAccount, id: string) {
  const { status } = await call(
    ctx,
    account,
    "POST",
    `/ci/runners/${encodeURIComponent(id)}/cancel`,
    {
      timeoutMs: READ_TIMEOUT_MS,
    },
  );
  return status;
}

const groundboxAdapter: ProviderAdapter<GroundboxAccount> = {
  // The Free plan's jobs at once; Starter has 40 and Team 60. Past it Groundbox queues the runner
  // instead of refusing it. https://groundbox.dev/docs/ci/labels
  limits: { jobs: 20 },
  // POST /ci/runners with the lease id as the Idempotency-Key, retried once when the first try
  // times out (after FIRST_TRY_MS) or the connection drops, all inside START_BUDGET_MS. The retry
  // sends the same body (the same JIT config), as Groundbox needs for the key to replay.
  async start(ctx, account, lease): Promise<StartResult> {
    const body = runnerBody(lease);
    if (!body)
      return {
        ok: false,
        refusal: {
          code: "unsupported",
          detailCode: "size_unavailable",
          outcome: "failed",
          retryAfterSeconds: null,
        },
        message: `Groundbox has no ${lease.shape.os}/${lease.shape.arch} machine with ${lease.shape.cpus} vCPUs`,
      };
    const deadline = ctx.now() + START_BUDGET_MS;
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - ctx.now();
      if (left <= 0) break;
      try {
        const answer = await call(ctx, account, "POST", "/ci/runners", {
          body,
          idempotencyKey: lease.leaseId,
          timeoutMs: attempt === 0 ? Math.min(left, FIRST_TRY_MS) : left,
        });
        if (answer.status === 200 || answer.status === 201) {
          if (!isRunner(answer.body))
            return {
              ok: false,
              refusal: null,
              message: "Groundbox answered without a runner",
            };
          const hold = accountHold(answer.body);
          if (hold) {
            await cancelRunner(ctx, account, answer.body.id).catch(() => undefined);
            return {
              ok: false,
              refusal: {
                code: "quota_exceeded",
                detailCode: hold,
                outcome: "failed",
                retryAfterSeconds: null,
              },
              message: `Groundbox is holding the runner (${hold})`,
            };
          }
          return { ok: true, providerRef: answer.body.id, acceptedAt: answer.body.created_at };
        }
        const refusal = groundboxError(answer.status, answer.body, answer.retryAfter);
        return {
          ok: false,
          refusal,
          message: `Groundbox answered ${answer.status} (${refusal.detailCode ?? refusal.code})`,
        };
      } catch (error) {
        lastError = errorText(error);
      }
    }
    return {
      ok: false,
      refusal: null,
      message: `no answer from Groundbox in ${START_BUDGET_MS / 1000} s${lastError ? `: ${lastError}` : ""}`,
    };
  },

  async status(ctx, account, leaseId) {
    const runner = await findRunner(ctx, account, leaseId);
    return runner ? leaseStatus(runner) : "unknown";
  },

  // Canceling a runner that already ended changes nothing and still answers 200. Groundbox keeps
  // no tombstone, so a cancel that beats a slow start finds nothing ("unknown") and RelayRunner
  // tries again.
  async cancel(ctx, account, leaseId): Promise<CancelResult> {
    const runner = await findRunner(ctx, account, leaseId).catch(() => undefined);
    if (runner === undefined) return false;
    if (runner === null) return "unknown";
    const status = await cancelRunner(ctx, account, runner.id).catch(() => null);
    return status === 200 ? "cancelled" : status === 404 ? "unknown" : false;
  },

  async usage(ctx, account, leaseId) {
    const runner = await findRunner(ctx, account, leaseId).catch(() => null);
    return runner ? runnerUsage(runner, ctx.now()) : null;
  },
};

export default groundboxAdapter;

// PC Place starts a virtual machine (a "PC") per lease (https://pc.place/docs/api/pcs). The PC is
// named after the lease id, which fits PC Place's rule for names, so every later call finds it by
// that name and the adapter keeps nothing.
//
// The PC's start command downloads GitHub's runner and runs it with the lease's JIT config, so it
// takes the one job. The config goes in the command's stdin: PC Place's API shows the command.
//
// A PC keeps running (and billing) after the runner exits, so the adapter has release(), which
// deletes it once the job finished. PC Place also deletes it by itself after `delete_after`.
//
// PC Place announced `labels`, `start` and GET /pcs/{name}/usage in December 2026, before they were
// live. Until `start` is, its answer has no `start` field, so the adapter waits for the PC to run and
// sends the same command itself (https://pc.place/docs/api/work-on-a-pc).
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

export const PCPLACE_API = "https://api.pc.place/v1";

// How long one call may take. PC Place answers a start as soon as the PC is assigned
// (`Prefer: respond-async`).
const TIMEOUT_MS = 10_000;
// How long a whole start may take, with the wait for the PC: a second or two for one PC Place had
// ready, else about 16 seconds. No pick waits on it: the ProviderRunner starts a lease once GitHub
// queued its job, and gives a start up after 30 seconds.
const START_BUDGET_MS = 20_000;
const POLL_MS = 1_000;
// A job runs for at most 60 minutes there. The PC gets 5 more, since downloading and starting the
// runner count too.
const MAX_JOB_SECONDS = 3600;
const EXTRA_SECONDS = 300;

/** The PC Place sizes RelayRunner starts, smallest first. Linux x64 only. */
const SIZES = [
  { size: "8gb", cpus: 2, memoryGib: 8 },
  { size: "16gb", cpus: 4, memoryGib: 16 },
] as const;

/** The smallest size with at least the lease's cpus and memory, or null when none fits. */
export function sizeFor(shape: LeaseShape) {
  if (shape.os.toLowerCase() !== "linux" || shape.arch.toLowerCase() !== "x64") return null;
  const fits = SIZES.find((s) => s.cpus >= shape.cpus && s.memoryGib >= shape.memoryGib);
  return fits?.size ?? null;
}

// The latest release's version comes from github.com's redirect, not the API, so it doesn't spend
// GitHub's per-IP API quota.
export const RUN_COMMAND = `mkdir -p ~/actions-runner && cd ~/actions-runner \\
  && V=$(curl -fsSLo /dev/null -w '%{url_effective}' https://github.com/actions/runner/releases/latest | sed 's|.*/v||') \\
  && curl -fsSL "https://github.com/actions/runner/releases/download/v$V/actions-runner-linux-x64-$V.tar.gz" | tar xz \\
  && IFS= read -r JIT && ./run.sh --jitconfig "$JIT"`;

/** The body of POST /pcs for a lease, or null when PC Place has no machine that fits. */
export function pcBody(lease: Lease) {
  const size = sizeFor(lease.shape);
  if (!size) return null;
  return {
    name: lease.leaseId,
    size,
    delete_after: Math.min(MAX_JOB_SECONDS, Math.max(60, lease.maxRuntimeSeconds)) + EXTRA_SECONDS,
    labels: { lease: lease.leaseId, customer: lease.customer },
    start: { command: RUN_COMMAND, stdin: `${lease.github.jitConfig}\n` },
  };
}

/** A PC, as PC Place answers it (the fields the adapter reads). */
export interface Pc {
  state: string;
  created?: string | null;
  start?: { state?: string | null } | null;
}

const isPc = (body: unknown): body is Pc => typeof (body as Pc | null)?.state === "string";

const isGone = (pc: Pc) => pc.state === "deleting" || pc.state === "deleted";

/** Where a PC is, in the v1 contract's words. */
export function leaseStatus(pc: Pc): LeaseStatus {
  if (isGone(pc)) return "ended";
  if (pc.state === "failed") return "failed";
  const command = pc.start?.state;
  // A PC whose command the adapter sent has no `start`, so it reads as starting until it's deleted.
  if (command === "running" || command === "ended" || command === "failed") return command;
  return "starting";
}

interface Answer {
  status: number;
  body: unknown;
  retryAfter: string | null;
}

const CODES: Record<number, ErrorCode> = {
  401: "unauthenticated",
  // The account needs a card or more credit.
  402: "quota_exceeded",
  403: "forbidden",
  409: "conflict",
  // The account's PCs or memory running at once are at its limit.
  429: "rate_limited",
  503: "unavailable",
};

/** The v1 error a PC Place answer to a start means. */
export function startRefusal({ status, body, retryAfter }: Answer): Refusal {
  const { code, retry_minutes: minutes } = (body ?? {}) as {
    code?: unknown;
    retry_minutes?: unknown;
  };
  const header = retryAfter === null ? Number.NaN : Number(retryAfter);
  const fromBody = typeof minutes === "number" && minutes >= 0 ? Math.ceil(minutes * 60) : null;
  return {
    code: CODES[status] ?? (status >= 400 && status < 500 ? "invalid_request" : "provider_error"),
    detailCode: typeof code === "string" ? code : null,
    // 409: the lease's name is taken, or its first start is still being handled, so its PC may be
    // there. The other refusals started nothing.
    outcome: status === 409 || (status >= 500 && status !== 503) ? "unknown" : "failed",
    retryAfterSeconds: Number.isFinite(header) && header >= 0 ? header : fromBody,
  };
}

async function call(
  ctx: AdapterContext,
  account: AdapterAccount,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Answer> {
  // Not AbortSignal.timeout: its timer can't be cancelled, so it would keep the caller awake.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    options.timeoutMs ?? TIMEOUT_MS,
  );
  try {
    const response = await ctx.fetch(`${PCPLACE_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${account.key}`,
        accept: "application/json",
        ...(options.body !== undefined && { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    return { status: response.status, body, retryAfter: response.headers.get("retry-after") };
  } finally {
    clearTimeout(timer);
  }
}

const pathOf = (leaseId: string) => `/pcs/${encodeURIComponent(leaseId)}`;

const refusedAfterMake = (code: ErrorCode, detailCode: string, message: string): StartResult => ({
  ok: false,
  refusal: { code, detailCode, outcome: "unknown", retryAfterSeconds: null },
  message,
});

/**
 * Runs the lease's command on a PC made without one: waits until the PC runs, then sends it. The
 * Idempotency-Key makes a repeat after a lost answer safe. Null once the command runs. After a
 * refusal RelayRunner cancels the lease, which deletes the PC.
 */
async function runCommand(
  ctx: AdapterContext,
  account: AdapterAccount,
  lease: Lease,
  start: { command: string; stdin: string },
  made: Pc,
  deadline: number,
): Promise<StartResult | null> {
  const path = pathOf(lease.leaseId);
  let pc = made;
  for (;;) {
    if (isGone(pc) || pc.state === "failed" || pc.state === "paused")
      return refusedAfterMake(
        "provider_error",
        "machine_failed",
        `PC Place's machine didn't start (${pc.state})`,
      );
    const timeoutMs = Math.min(TIMEOUT_MS, deadline - ctx.now());
    if (timeoutMs <= 0)
      return refusedAfterMake(
        "timeout",
        "start_timeout",
        "PC Place's machine wasn't ready in 20 seconds",
      );
    if (pc.state === "running") {
      const sent = await call(ctx, account, "POST", `${path}/commands`, {
        body: start,
        headers: { "idempotency-key": `${lease.leaseId}-run` },
        timeoutMs,
      }).catch(() => null);
      if (sent && sent.status >= 200 && sent.status <= 299) return null;
      // 409: the PC is still busy. No answer or a 5xx: the same key can't run it twice.
      if (sent && sent.status !== 409 && sent.status < 500)
        return refusedAfterMake(
          "provider_error",
          "command_refused",
          `PC Place answered ${sent.status} to the runner's command`,
        );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (pc.state === "running") continue;
    const read = await call(ctx, account, "GET", path, {
      timeoutMs: Math.max(1, Math.min(TIMEOUT_MS, deadline - ctx.now())),
    }).catch(() => null);
    if (read?.status === 404) pc = { state: "deleted" };
    else if (read?.status === 200 && isPc(read.body)) pc = read.body;
  }
}

/** Deletes the lease's PC. "unknown" when PC Place has none by that name. */
async function deletePc(
  ctx: AdapterContext,
  account: AdapterAccount,
  leaseId: string,
): Promise<CancelResult> {
  const answer = await call(ctx, account, "DELETE", pathOf(leaseId)).catch(() => null);
  if (answer?.status === 200 || answer?.status === 202) return "cancelled";
  return answer?.status === 404 ? "unknown" : false;
}

const pcplaceAdapter: ProviderAdapter<AdapterAccount> = {
  // The lease id is also the Idempotency-Key, so a repeat gets the same PC for 24 hours.
  async start(ctx, account, lease): Promise<StartResult> {
    const deadline = ctx.now() + START_BUDGET_MS;
    const body = pcBody(lease);
    const { os, arch, cpus, memoryGib } = lease.shape;
    if (!body)
      return {
        ok: false,
        refusal: {
          code: "unsupported",
          detailCode: "size_unavailable",
          outcome: "failed",
          retryAfterSeconds: null,
        },
        message: `PC Place has no ${os}/${arch} machine with ${cpus} vCPUs and ${memoryGib} GiB of memory`,
      };
    let answer: Answer;
    try {
      answer = await call(ctx, account, "POST", "/pcs", {
        body,
        headers: { "idempotency-key": lease.leaseId, prefer: "respond-async" },
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { ok: false, refusal: null, message: `no answer from PC Place: ${text}` };
    }
    if (answer.status < 200 || answer.status > 299) {
      const refusal = startRefusal(answer);
      return {
        ok: false,
        refusal,
        message: `PC Place answered ${answer.status} (${refusal.detailCode ?? refusal.code})`,
      };
    }
    const pc = answer.body;
    if (!isPc(pc)) return { ok: false, refusal: null, message: "PC Place answered without a PC" };
    // A repeated start whose PC was deleted since, such as by a cancel.
    if (isGone(pc))
      return {
        ok: false,
        refusal: {
          code: "conflict",
          detailCode: "lease_cancelled",
          outcome: "failed",
          retryAfterSeconds: null,
        },
        message: "PC Place already deleted this lease's machine",
      };
    if (!pc.start) {
      const refused = await runCommand(ctx, account, lease, body.start, pc, deadline);
      if (refused) return refused;
    }
    return { ok: true, providerRef: lease.leaseId, acceptedAt: pc.created ?? null };
  },

  // With a ref the PC existed, so one PC Place no longer has was deleted.
  async status(ctx, account, leaseId, ref) {
    const { status, body } = await call(ctx, account, "GET", pathOf(leaseId));
    if (status === 404) return ref ? "ended" : "unknown";
    if (status !== 200 || !isPc(body)) throw new Error(`PC Place answered ${status} to a PC read`);
    return leaseStatus(body);
  },

  async cancel(ctx, account, leaseId, _reason, ref) {
    const result = await deletePc(ctx, account, leaseId);
    return result === "unknown" && ref ? "cancelled" : result;
  },

  async release(ctx, account, leaseId) {
    return (await deletePc(ctx, account, leaseId)) !== false;
  },

  // Final one to two minutes after the PC was deleted, and readable for 90 days. A 404 or 409 has no
  // count in it, so it's null ("can't say"), never 0 seconds.
  async usage(ctx, account, leaseId): Promise<Usage | null> {
    const answer = await call(ctx, account, "GET", `${pathOf(leaseId)}/usage`).catch(() => null);
    const usage = answer?.body as {
      billed_seconds?: unknown;
      started?: string | null;
      ended?: string | null;
      final?: boolean;
      as_of?: string | null;
    } | null;
    if (answer?.status !== 200 || typeof usage?.billed_seconds !== "number") return null;
    return {
      status: usage.final === true ? "final" : "accruing",
      ...(usage.as_of && { as_of: usage.as_of }),
      lines:
        usage.billed_seconds > 0
          ? [
              {
                item: "machine",
                quantity: String(usage.billed_seconds),
                unit: "machine_second",
                start: usage.started ?? null,
                end: usage.ended ?? null,
              },
            ]
          : [],
    };
  },
};

export default pcplaceAdapter;

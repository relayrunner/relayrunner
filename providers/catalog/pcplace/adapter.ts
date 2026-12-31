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
// live. Until `start` is, its answer has no `start` field and the PC would never run a job, so the
// start is refused.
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

// Answer a start within this long: the pick waits on it. PC Place answers as soon as the PC is
// assigned (`Prefer: respond-async`).
const TIMEOUT_MS = 10_000;
// A cancel that arrives while PC Place is still taking in the start is answered 503, and works about a
// second later (https://pc.place/docs/ci-adapters).
const CANCEL_RETRY_MS = 1000;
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
  // PC Place pauses a PC when the account's credit runs out, and nothing resumes it, so a job on it
  // never finishes. One whose command already ended did its job.
  if (pc.state === "paused") return command === "ended" ? "ended" : "failed";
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
  const {
    code,
    retry_minutes: minutes,
    status: state,
  } = (body ?? {}) as { code?: unknown; retry_minutes?: unknown; status?: unknown };
  const header = retryAfter === null ? Number.NaN : Number(retryAfter);
  const fromBody = typeof minutes === "number" && minutes >= 0 ? Math.ceil(minutes * 60) : null;
  // 409: the lease's name is taken, or its first start is still being handled. 422: the lease's key
  // came before with another body. A PC may be there after either. A 503 started nothing, unless its
  // server didn't answer. https://pc.place/docs/ci-adapters
  const maybeStarted =
    status === 409 || status === 422 || (status === 503 ? state === "unreachable" : status >= 500);
  return {
    code: CODES[status] ?? (status >= 400 && status < 500 ? "invalid_request" : "provider_error"),
    detailCode: typeof code === "string" ? code : null,
    outcome: maybeStarted ? "unknown" : "failed",
    retryAfterSeconds: Number.isFinite(header) && header >= 0 ? header : fromBody,
  };
}

async function call(
  ctx: AdapterContext,
  account: AdapterAccount,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer> {
  // Not AbortSignal.timeout: its timer can't be cancelled, so it would keep the caller awake.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    TIMEOUT_MS,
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

/** Asks PC Place to delete the lease's PC. Null when it didn't answer. */
const requestDelete = (ctx: AdapterContext, account: AdapterAccount, leaseId: string) =>
  call(ctx, account, "DELETE", pathOf(leaseId)).catch(() => null);

/** Whether the lease's PC is deleted. "unknown" when PC Place has none by that name. */
function deleteResult(answer: Answer | null): CancelResult {
  if (answer?.status === 200 || answer?.status === 202) return "cancelled";
  return answer?.status === 404 ? "unknown" : false;
}

const pcplaceAdapter: ProviderAdapter<AdapterAccount> = {
  // 32 GB of memory at once with a card on the account, and every size has 4 GB per vCPU.
  // https://pc.place/docs/limits.md
  limits: { vcpus: 8 },
  // The lease id is also the Idempotency-Key, so a repeat gets the same PC for 24 hours.
  async start(ctx, account, lease): Promise<StartResult> {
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
    // PC Place made the PC but not its start command, so no runner will come up. RelayRunner
    // cancels a refused lease, which deletes the PC.
    if (!pc.start)
      return {
        ok: false,
        refusal: {
          code: "provider_error",
          detailCode: "start_missing",
          outcome: "unknown",
          retryAfterSeconds: null,
        },
        message: "PC Place started a machine without its start command",
      };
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
    let answer = await requestDelete(ctx, account, leaseId);
    // Its server not answering ("unreachable") takes longer to pass, so RelayRunner's own retries
    // cover that, as they do a second 503.
    const { status } = (answer?.body ?? {}) as { status?: unknown };
    if (answer?.status === 503 && status !== "unreachable") {
      await new Promise((resolve) => setTimeout(resolve, CANCEL_RETRY_MS));
      answer = await requestDelete(ctx, account, leaseId);
    }
    const result = deleteResult(answer);
    return result === "unknown" && ref ? "cancelled" : result;
  },

  async release(ctx, account, leaseId) {
    return deleteResult(await requestDelete(ctx, account, leaseId)) !== false;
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

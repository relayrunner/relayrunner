// The adapter for providers that implement RelayRunner's own Provider API v1 (providers/api): four
// endpoints under the base URL the provider gives RelayRunner, called with the key it issued to
// RelayRunner's partner account. Every provider that speaks the spec uses it; its catalog folder's
// adapter.ts is just `export default providerApiAdapter()`. A provider with an API of its own
// writes an adapter of its own instead.
import {
  type AdapterContext,
  ERROR_CODES,
  type Lease,
  type ProviderAdapter,
  type Refusal,
  type StartResult,
  type Usage,
} from "./index.ts";

/** Where a Provider API provider is and the key RelayRunner calls it with. */
export interface ApiAccount {
  /** HTTPS, without a trailing slash, such as https://api.example.com/v1. */
  baseUrl: string;
  key: string;
}

// Answer POST /runners within this long, a retry included.
export const START_BUDGET_MS = 10_000;
// Status, cancel and usage reads.
const READ_TIMEOUT_MS = 10_000;
// The most of an answer RelayRunner reads: every answer in the contract is a few hundred bytes, and
// a larger one is cut off (and then fails to parse) rather than held in memory.
const MAX_BODY_BYTES = 64 * 1024;

const CODES = new Set<string>(ERROR_CODES);

/** The error in an answer, by the contract's shape; a body without one reads as provider_error. */
export function apiError(status: number, body: unknown): Refusal {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  const code = typeof error?.code === "string" && CODES.has(error.code) ? error.code : null;
  const retry = error?.retry_after_seconds;
  return {
    code: (code ??
      (status === 401
        ? "unauthenticated"
        : status === 429
          ? "rate_limited"
          : "provider_error")) as Refusal["code"],
    outcome: code && error?.outcome === "failed" ? "failed" : "unknown",
    detailCode: typeof error?.detail_code === "string" ? error.detail_code : null,
    retryAfterSeconds: typeof retry === "number" && retry >= 0 ? retry : null,
  };
}

/** The body of POST /runners for a lease. */
export function leaseBody(lease: Lease) {
  const { github } = lease;
  return {
    lease_id: lease.leaseId,
    customer: lease.customer,
    shape: {
      os: lease.shape.os,
      arch: lease.shape.arch,
      cpus: lease.shape.cpus,
      memory_gib: lease.shape.memoryGib,
    },
    github: {
      repository: github.repository,
      ...(github.workflowRunId !== undefined && { workflow_run_id: github.workflowRunId }),
      ...(github.runAttempt !== undefined && { run_attempt: github.runAttempt }),
      ...(github.workflowJobId ? { workflow_job_id: github.workflowJobId } : {}),
      ...(github.runnerName && { runner_name: github.runnerName }),
      jit_config: github.jitConfig,
    },
    expires_at: lease.expiresAt,
    max_runtime_seconds: lease.maxRuntimeSeconds,
  };
}

/**
 * What an answer to POST /runners means. Any 200 or 202 is an acceptance: the provider names no
 * rate, since RelayRunner prices the lease at the listed price it picked before asking.
 */
export function startAnswer(status: number, body: unknown): StartResult {
  if (status === 202 || status === 200) {
    const ref = (body as { provider_ref?: unknown } | null)?.provider_ref;
    const at = (body as { accepted_at?: unknown } | null)?.accepted_at;
    return {
      ok: true,
      providerRef: typeof ref === "string" ? ref : null,
      acceptedAt: typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null,
    };
  }
  // Another 2xx isn't an acceptance either.
  if (status >= 200 && status < 300)
    return {
      ok: false,
      refusal: {
        code: "provider_error",
        detailCode: "rate_not_accepted",
        outcome: "failed",
        retryAfterSeconds: null,
      },
      message: `the provider answered ${status}`,
    };
  const refusal = apiError(status, body);
  return {
    ok: false,
    refusal,
    message: `the provider answered ${status} (${refusal.detailCode ?? refusal.code})`,
  };
}

async function boundedText(response: Response, max: number) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size > max) {
    await reader.cancel().catch(() => undefined);
    return "";
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function call(
  ctx: AdapterContext,
  account: ApiAccount,
  method: string,
  path: string,
  options: { body?: unknown; idempotencyKey?: string; timeoutMs: number },
) {
  // Not AbortSignal.timeout: its timer can't be cancelled, so after an answer it would keep the
  // calling Durable Object awake, and billed, until it fired.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    options.timeoutMs,
  );
  try {
    const response = await ctx.fetch(`${account.baseUrl}${path}`, {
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
    const text = await boundedText(response, MAX_BODY_BYTES);
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const apiAdapter: ProviderAdapter<ApiAccount> = {
  // POST /runners, retried once with the same Idempotency-Key when the first try times out or the
  // connection drops, all inside START_BUDGET_MS.
  async start(ctx, account, lease) {
    const body = leaseBody(lease);
    const deadline = ctx.now() + START_BUDGET_MS;
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - ctx.now();
      if (left <= 0) break;
      try {
        const answer = await call(ctx, account, "POST", "/runners", {
          body,
          idempotencyKey: lease.leaseId,
          timeoutMs: left,
        });
        return startAnswer(answer.status, answer.body);
      } catch (error) {
        lastError = errorText(error);
      }
    }
    return {
      ok: false,
      refusal: null,
      message: `no answer from the provider in ${START_BUDGET_MS / 1000} s${lastError ? `: ${lastError}` : ""}`,
    };
  },

  async status(ctx, account, leaseId) {
    const { status, body } = await call(ctx, account, "GET", `/runners/${leaseId}`, {
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (status === 404) return "unknown";
    if (status !== 200) throw new Error(`the provider answered ${status} to a status read`);
    return (body as { status: Awaited<ReturnType<ProviderAdapter<ApiAccount>["status"]>> }).status;
  },

  async cancel(ctx, account, leaseId, reason) {
    // The provider remembers a lease it never saw (a tombstone) and answers 200, so a start that
    // arrives after its cancel is refused. A provider takes a reason it doesn't know as not_needed.
    const { status } = await call(
      ctx,
      account,
      "DELETE",
      `/runners/${leaseId}?reason=${encodeURIComponent(reason)}`,
      { timeoutMs: READ_TIMEOUT_MS },
    );
    // 404 breaks the contract, but may only mean a start the provider hasn't finished yet.
    return status === 200 ? "cancelled" : status === 404 ? "unknown" : false;
  },

  async usage(ctx, account, leaseId) {
    const { status, body } = await call(ctx, account, "GET", `/runners/${leaseId}/usage`, {
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (status !== 200) return null;
    const usage = body as Partial<Usage> | null;
    if ((usage?.status !== "accruing" && usage?.status !== "final") || !Array.isArray(usage.lines))
      return null;
    return usage as Usage;
  },
};

/** The adapter for a provider that implements the Provider API. */
export const providerApiAdapter = (): ProviderAdapter<ApiAccount> => apiAdapter;

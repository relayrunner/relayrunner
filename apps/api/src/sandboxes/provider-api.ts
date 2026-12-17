// Providers that implement RelayRunner's Provider API v1: four endpoints under {base}/v1, called with a key the provider issued to RelayRunner's partner account. RelayRunner mints
// the one-job runner and the provider starts a VM with it, like any sandbox provider, except the
// account is RelayRunner's own rather than the workspace's: each workspace is an opaque `customer`
// inside it.
//
// The provider's base URL and key come from its console (provider_api); for `mock` alone, Worker
// vars stand in until the console has them. The Router asks for the runner during the pick
// (src/routing/api-provider-pick.ts) and a ProviderRunner watches it after
// (src/durable-objects/provider-runner.ts), charging a runner that took its job from its final usage
// (src/receipts.ts).
import {
  costPrice,
  servableRates,
  shapeFits,
  DECIMAL,
  dayOf,
  type PriceFileApi,
  priceFileApi,
  priceFileShapes,
  type RowShape,
} from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  hasProviderApi,
  providerApiCredentials,
} from "../providers/connections/provider-api-config.ts";
import { errorMessage } from "../errors.ts";
import type { SandboxAdapter, SandboxFailure, SandboxSpec } from "./adapter.ts";

// Answer POST /runners within this long, a retry included.
export const START_BUDGET_MS = 10_000;
// Status, cancel and usage reads.
const READ_TIMEOUT_MS = 10_000;
// How long the provider may wait before starting the runner: a JIT config is only good for a bit.
const EXPIRES_MS = 5 * 60_000;

export interface ProviderApiAccount {
  provider: SandboxProviderId;
  baseUrl: string;
  key: string;
  customer: string;
}

export interface ProviderApiConfig {
  baseUrl: string;
  key: string;
}

/** A base URL RelayRunner will call: HTTPS, without a trailing slash. */
export const normalizeBaseUrl = (url: string) => {
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.startsWith("https://") ? trimmed : null;
};

/** The provider's base URL and key from its console, else (mock only) the Worker's vars. */
export async function providerApiSettings(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
): Promise<ProviderApiConfig | null> {
  const saved = await providerApiCredentials(db, env, provider).catch(() => null);
  const baseUrl = saved && normalizeBaseUrl(saved.baseUrl);
  if (saved && baseUrl) return { baseUrl, key: saved.key };
  return providerApiConfig(env, provider);
}

/** The mock's base URL and key from the Worker's vars and secrets, or null when unset. */
export function providerApiConfig(env: Env, provider: SandboxProviderId): ProviderApiConfig | null {
  if (provider !== "mock") return null;
  const baseUrl = env.MOCK_PROVIDER_API_URL?.replace(/\/+$/, "");
  const key = env.MOCK_PROVIDER_API_KEY;
  return baseUrl?.startsWith("https://") && key ? { baseUrl, key } : null;
}

/**
 * The workspace's `customer` id with one provider: stable, opaque, and different per provider, so
 * the provider can't link a workspace across providers or learn its id.
 */
export async function customerId(provider: string, workspaceId: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`relayrunner-customer:${provider}:${workspaceId}`),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `cus-${hex.slice(0, 24)}`;
}

// Crockford base32, lowercase: the contract's lease id alphabet.
const ULID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A lowercase ULID: 10 characters of milliseconds, then 16 random ones. */
export function ulid(now = Date.now()) {
  let time = "";
  let ms = now;
  for (let i = 0; i < 10; i++) {
    time = ULID_ALPHABET[ms % 32] + time;
    ms = Math.floor(ms / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  return time + [...random].map((b) => ULID_ALPHABET[b % 32]).join("");
}

/** A lease id matches this. It's also the start's Idempotency-Key. */
export const LEASE_ID = /^lse-[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * A new lease id (`lse-` + lowercase ULID), which names the runner in every later call. The
 * database keeps calling it the request id (runner_request.request_id).
 */
export const newRequestId = (now = Date.now()) => `lse-${ulid(now)}`;

/** The body of POST /v1/runners for one job. */
export function startBody(
  spec: SandboxSpec,
  requestId: string,
  customer: string,
  now = Date.now(),
) {
  return {
    lease_id: requestId,
    customer,
    shape: {
      // Every relay asks for Linux x64 today; os/arch from the job come with #538.
      os: "linux",
      arch: "x64",
      cpus: spec.cpus,
      memory_gib: Math.round(spec.memoryMiB / 1024),
    },
    github: {
      repository: spec.repo,
      ...(spec.runId !== undefined && { workflow_run_id: spec.runId }),
      ...(spec.runAttempt !== undefined && { run_attempt: spec.runAttempt }),
      ...(spec.jobId ? { workflow_job_id: spec.jobId } : {}),
      ...(spec.runnerName && { runner_name: spec.runnerName }),
      jit_config: spec.jitConfig,
    },
    expires_at: new Date(now + EXPIRES_MS).toISOString(),
    max_runtime_seconds: Math.floor(spec.timeoutMs / 1000),
  };
}

type Fetch = typeof fetch;

/** Every v1 path sits under {base}/v1; a base URL saved with /v1 on the end already has it. */
export const v1Root = (baseUrl: string) => (baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`);

// The most of a provider's answer RelayRunner reads: every answer in the guide is a few hundred
// bytes, and a larger one is cut off (and then fails to parse) rather than held in memory.
const MAX_BODY_BYTES = 64 * 1024;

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

// The contract's error codes (closed: a new one needs v2). outcome failed: nothing started and
// nothing is billed; unknown: something may have started.
const ERROR_CODES = new Set([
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
]);

export interface ApiError {
  code: string;
  outcome: "failed" | "unknown";
  detailCode: string | null;
  retryAfterSeconds: number | null;
}

/** The error in an answer, by the contract's shape; a body without one reads as provider_error. */
export function apiError(status: number, body: unknown): ApiError {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  const code = typeof error?.code === "string" && ERROR_CODES.has(error.code) ? error.code : null;
  const retry = error?.retry_after_seconds;
  return {
    code:
      code ??
      (status === 401 ? "unauthenticated" : status === 429 ? "rate_limited" : "provider_error"),
    outcome: code && error?.outcome === "failed" ? "failed" : "unknown",
    detailCode: typeof error?.detail_code === "string" ? error.detail_code : null,
    retryAfterSeconds: typeof retry === "number" && retry >= 0 ? retry : null,
  };
}

/** The rate a provider accepted a lease at, from its 202. */
export interface Accepted {
  rate: string;
  allocated: string;
  providerRef: string | null;
  acceptedAt: string | null;
}

/**
 * What an answer to POST /v1/runners means to the Router. A 202 counts only when it names exactly
 * one machine rate we can buy and sell for the provider: anything else is refused, and the lease
 * cancelled.
 */
export function startOutcome(
  status: number,
  body: unknown,
  servable: string[],
  expected?: string[],
): ({ ok: true } & Accepted) | SandboxFailure {
  if (status === 202 || status === 200) {
    const rates = (body as { rates?: unknown } | null)?.rates;
    const lines = Array.isArray(rates) ? (rates as Record<string, unknown>[]) : [];
    const line = lines.length === 1 ? lines[0] : null;
    if (
      !line ||
      line.item !== "machine" ||
      typeof line.rate !== "string" ||
      !servable.includes(line.rate) ||
      typeof line.allocated !== "string" ||
      !DECIMAL.test(line.allocated)
    )
      return {
        ok: false,
        reason: "error",
        message: "the provider accepted at a rate we can't serve",
      };
    if (expected && !expected.includes(line.rate))
      return {
        ok: false,
        reason: "error",
        message: `the provider served ${line.rate}, not its cheapest row that fits (${expected.join(" or ")})`,
      };
    const ref = (body as { provider_ref?: unknown }).provider_ref;
    const at = (body as { accepted_at?: unknown }).accepted_at;
    return {
      ok: true,
      rate: line.rate,
      allocated: line.allocated,
      providerRef: typeof ref === "string" ? ref : null,
      acceptedAt: typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null,
    };
  }
  const { code, detailCode } = apiError(status, body);
  // A 2xx other than 200/202 still isn't an acceptance.
  const said = ` (${detailCode ?? code})`;
  if (code === "unavailable" || code === "rate_limited")
    return { ok: false, reason: "full", message: `the provider is full${said}` };
  if (code === "unauthenticated" || code === "forbidden")
    return { ok: false, reason: "auth", message: "the provider refused our key" };
  if (code === "unsupported")
    return { ok: false, reason: "error", message: `the provider can't serve this job${said}` };
  if (code === "quota_exceeded")
    return { ok: false, reason: "error", message: `the partner account can't pay${said}` };
  return { ok: false, reason: "error", message: `the provider answered ${status}${said}` };
}

async function call(
  fetcher: Fetch,
  account: Pick<ProviderApiAccount, "baseUrl" | "key">,
  method: string,
  path: string,
  options: { body?: unknown; idempotencyKey?: string; timeoutMs: number },
) {
  // Not AbortSignal.timeout: its timer can't be cancelled, so after an answer it would keep the
  // calling Durable Object (Router, ProviderRunner) awake, and billed, until it fired.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    options.timeoutMs,
  );
  try {
    return await send(fetcher, account, method, path, options, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function send(
  fetcher: Fetch,
  account: Pick<ProviderApiAccount, "baseUrl" | "key">,
  method: string,
  path: string,
  options: { body?: unknown; idempotencyKey?: string },
  signal: AbortSignal,
) {
  const response = await fetcher(`${v1Root(account.baseUrl)}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${account.key}`,
      accept: "application/json",
      ...(options.body !== undefined && { "content-type": "application/json" }),
      ...(options.idempotencyKey && { "idempotency-key": options.idempotencyKey }),
    },
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    signal,
  });
  const text = await boundedText(response, MAX_BODY_BYTES);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

/**
 * Calls POST /v1/runners, retrying once with the same Idempotency-Key when the first try times out or
 * the connection drops, all inside START_BUDGET_MS.
 */
export async function startRunner(
  account: ProviderApiAccount,
  spec: SandboxSpec,
  options: {
    fetcher?: Fetch;
    requestId?: string;
    now?: () => number;
    servable?: string[];
    // The cheapest fitting rows, when we could read the price file: any other rate is refused.
    expected?: string[];
  } = {},
) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const requestId = options.requestId ?? newRequestId();
  const servable = options.servable ?? servableRates(account.provider, dayOf(new Date(now())));
  const body = startBody(spec, requestId, account.customer, now());
  const deadline = now() + START_BUDGET_MS;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - now();
    if (left <= 0) break;
    try {
      const answer = await call(fetcher, account, "POST", "/runners", {
        body,
        idempotencyKey: requestId,
        timeoutMs: left,
      });
      return {
        requestId,
        answer,
        outcome: startOutcome(answer.status, answer.body, servable, options.expected),
      };
    } catch (error) {
      lastError = errorMessage(error);
    }
  }
  return {
    requestId,
    answer: null,
    outcome: {
      ok: false,
      reason: "error",
      message: `no answer from the provider in ${START_BUDGET_MS / 1000} s${lastError ? `: ${lastError}` : ""}`,
    } satisfies SandboxFailure,
  };
}

export type RunnerStatus = "starting" | "running" | "ended" | "cancelled" | "failed";

/** One line of a lease's usage: a quantity of one rate's unit, after the provider's minimum. */
export interface UsageLine {
  item: string;
  rate: string;
  quantity: string;
  unit: string;
  start?: string | null;
  end?: string | null;
}

export interface RunnerUsage {
  status: "accruing" | "final";
  as_of?: string;
  lines: UsageLine[];
}

export async function runnerStatus(
  account: ProviderApiAccount,
  requestId: string,
  fetcher: Fetch = fetch,
) {
  const { status, body } = await call(fetcher, account, "GET", `/runners/${requestId}`, {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (status === 404) return "unknown" as const;
  if (status !== 200) throw new Error(`the provider answered ${status} to a status read`);
  return (body as { status: RunnerStatus }).status;
}

/** The provider already cancelled the lease (conflict/lease_cancelled): no DELETE follows. */
export const leaseCancelled = (answer: { status: number; body: unknown } | null) =>
  !!answer &&
  apiError(answer.status, answer.body).code === "conflict" &&
  apiError(answer.status, answer.body).detailCode === "lease_cancelled";

/** Why RelayRunner cancels a runner (DELETE /runners/{id}). */
export type CancelReason = "not_online" | "not_needed" | "job_cancelled" | "job_taken";

export async function cancelRunner(
  account: ProviderApiAccount,
  requestId: string,
  reason: CancelReason,
  fetcher: Fetch = fetch,
) {
  // The provider remembers a lease it never saw (a tombstone) and answers 200, so a start that
  // arrives after its cancel is refused. A provider takes a reason it doesn't know as not_needed.
  const { status } = await call(
    fetcher,
    account,
    "DELETE",
    `/runners/${requestId}?reason=${encodeURIComponent(reason)}`,
    { timeoutMs: READ_TIMEOUT_MS },
  );
  // 404 breaks the contract, but may only mean a start the provider hasn't finished yet.
  return status === 200 ? "cancelled" : status === 404 ? "unknown" : false;
}

export async function runnerUsage(
  account: ProviderApiAccount,
  requestId: string,
  fetcher: Fetch = fetch,
): Promise<RunnerUsage | null> {
  const { status, body } = await call(fetcher, account, "GET", `/runners/${requestId}/usage`, {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (status !== 200) return null;
  const usage = body as Partial<RunnerUsage> | null;
  if ((usage?.status !== "accruing" && usage?.status !== "final") || !Array.isArray(usage.lines))
    return null;
  return usage as RunnerUsage;
}

/**
 * The Provider API facts in the provider's price file (its `api` block): the URL an operator set in
 * Admin › Providers, read like the daily price check reads it. Null when there's no file or block.
 */
/** A provider's price file as it serves it now, or null when it has no https price URL or fails. */
async function providerPriceFile(
  db: Db,
  provider: string,
  fetcher: Fetch,
  timeoutMs = READ_TIMEOUT_MS,
): Promise<string | null> {
  const [row] = await db
    .select({ priceUrl: schema.provider.priceUrl })
    .from(schema.provider)
    .where(eq(schema.provider.id, provider))
    .limit(1);
  if (!row?.priceUrl?.startsWith("https://")) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(row.priceUrl, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await boundedText(response, MAX_BODY_BYTES);
  } finally {
    clearTimeout(timer);
  }
}

/** The Provider API facts in a provider's price file (its `api` block). */
export async function providerApiTerms(
  db: Db,
  provider: string,
  fetcher: Fetch = fetch,
): Promise<PriceFileApi | null> {
  const body = await providerPriceFile(db, provider, fetcher);
  return body === null ? null : priceFileApi(body);
}

/** The machine each rate of a provider's price file runs on, or null when it can't be read now. */
export async function providerRowShapes(
  db: Db,
  provider: string,
  fetcher: Fetch = fetch,
  timeoutMs = READ_TIMEOUT_MS,
): Promise<Map<string, RowShape> | null> {
  const body = await providerPriceFile(db, provider, fetcher, timeoutMs);
  return body === null ? null : priceFileShapes(body);
}

/** What a lease asks a machine for: os and arch, and at least these cpus and GiB of memory. */
export interface LeaseShape {
  os: string;
  arch: string;
  cpus: number;
  memoryGib: number;
}

/**
 * The rates a provider may serve a lease at: the cheapest rows of its price file that we can buy
 * and sell and whose shape meets every minimum (more than one only when they tie on price). Empty
 * when no row fits.
 */
export function cheapestFit(
  provider: string,
  day: string,
  shapes: Map<string, RowShape>,
  want: LeaseShape,
): string[] {
  const cost = (rate: string) => costPrice(provider, rate, day)?.microsPerMinute ?? Infinity;
  const fitting = servableRates(provider, day).filter((rate) => {
    const row = shapes.get(rate);
    return row !== undefined && shapeFits(row, want);
  });
  const least = Math.min(...fitting.map(cost));
  return fitting.filter((rate) => cost(rate) === least);
}

/** An adapter for one Provider API provider (src/sandboxes/adapter.ts). */
export function providerApiAdapter(id: SandboxProviderId): SandboxAdapter<ProviderApiAccount> {
  return {
    id,
    // Every workspace can use it once the provider is configured: RelayRunner's partner account
    // pays, so there's nothing for the workspace to connect. Adding the step to the runner order is
    // what opts it in (the dashboard offers it behind `provider-api`).
    connected: async (db, _workspaceId, env) =>
      providerApiConfig(env, id) !== null || (await hasProviderApi(db, id)),
    // No local cap: the ProviderRunner asks the provider when GitHub queues the job, and it says full with a 429
    // (src/routing/api-provider-pick.ts).
    limit: async (db, workspaceId, env) =>
      (await providerApiAdapter(id).connected(db, workspaceId, env))
        ? Number.POSITIVE_INFINITY
        : null,
    account: async (env, db, workspaceId) => {
      const config = await providerApiSettings(env, db, id);
      if (!config) return null;
      return { provider: id, ...config, customer: await customerId(id, workspaceId) };
    },
    async start(_env, account, spec) {
      const { requestId, answer, outcome } = await startRunner(account, spec);
      // Anything but a 202 is cancelled, so a start the provider half made is stopped.
      if (!outcome.ok && !leaseCancelled(answer))
        await cancelRunner(account, requestId, "not_online").catch(() => undefined);
      if (!outcome.ok) return outcome;
      return { ok: true, sandboxId: requestId, rate: outcome.rate };
    },
    async status(_env, account, { sandboxId }) {
      try {
        const status = await runnerStatus(account, sandboxId);
        if (status === "starting" || status === "running") return { ok: true, exitCode: null };
        return { ok: true, exitCode: status === "ended" ? 0 : 1 };
      } catch (error) {
        return { ok: false, reason: "error", message: errorMessage(error) };
      }
    },
    async stop(_env, account, { sandboxId, reason }) {
      await cancelRunner(account, sandboxId, reason ?? "job_taken");
    },
  };
}

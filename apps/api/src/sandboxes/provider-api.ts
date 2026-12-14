// Providers that implement RelayRunner's Provider API (draft v0.2): four endpoints under one base
// URL, called with a key the provider issued to RelayRunner's partner account. RelayRunner mints
// the one-job runner and the provider starts a VM with it, like any sandbox provider, except the
// account is RelayRunner's own rather than the workspace's: each workspace is an opaque `customer`
// inside it.
//
// The provider's base URL and key come from its console (provider_api); for `mock` alone, Worker
// vars stand in until the console has them. The Router asks for the runner during the pick
// (src/routing/api-provider-pick.ts) and a ProviderRunner watches it after
// (src/durable-objects/provider-runner.ts), charging a runner that took its job from its final usage
// (src/receipts.ts).
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  hasProviderApi,
  providerApiCredentials,
} from "../providers/connections/provider-api-config.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";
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
  return `cus_${hex.slice(0, 24)}`;
}

/** A new request id, which names the runner in every later call. */
export const newRequestId = () => `req_${crypto.randomUUID().replaceAll("-", "")}`;

/** The body of POST /runners for one job. */
export function startBody(
  spec: SandboxSpec,
  requestId: string,
  customer: string,
  now = Date.now(),
) {
  return {
    request_id: requestId,
    customer,
    os: "linux",
    arch: "x64",
    cpus: spec.cpus,
    memory_gb: Math.round(spec.memoryMiB / 1024),
    repository: spec.repo,
    ...(spec.runId !== undefined && { workflow_run_id: spec.runId }),
    ...(spec.runAttempt !== undefined && { run_attempt: spec.runAttempt }),
    jit_config: spec.jitConfig,
    expires_at: new Date(now + EXPIRES_MS).toISOString(),
    max_runtime_seconds: Math.floor(spec.timeoutMs / 1000),
  };
}

type Fetch = typeof fetch;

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

interface ApiError {
  error?: { code?: string; message?: string };
}

const errorCode = (body: unknown) => (body as ApiError | null)?.error?.code;

/** What an answer to POST /runners means to the Router. */
export function startOutcome(
  status: number,
  body: unknown,
): { ok: true; rate: string; runnerId: string | null } | SandboxFailure {
  const code = errorCode(body);
  const said = code ? ` (${code})` : "";
  if (status === 202 || status === 200) {
    const rate = (body as { rate?: unknown } | null)?.rate;
    if (typeof rate !== "string" || !rate)
      return { ok: false, reason: "error", message: "the provider accepted without a rate" };
    const runnerId = (body as { runner_id?: unknown }).runner_id;
    return { ok: true, rate, runnerId: typeof runnerId === "string" ? runnerId : null };
  }
  if (status === 429 || status === 503)
    return { ok: false, reason: "full", message: `the provider is full${said}` };
  if (status === 401) return { ok: false, reason: "auth", message: "the provider refused our key" };
  if (status === 422)
    return { ok: false, reason: "error", message: `the provider can't serve this job${said}` };
  if (status === 402)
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
  const response = await fetcher(`${account.baseUrl}${path}`, {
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
 * Calls POST /runners, retrying once with the same Idempotency-Key when the first try times out or
 * the connection drops, all inside START_BUDGET_MS.
 */
export async function startRunner(
  account: ProviderApiAccount,
  spec: SandboxSpec,
  options: { fetcher?: Fetch; requestId?: string; now?: () => number } = {},
) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const requestId = options.requestId ?? newRequestId();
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
      return { requestId, answer, outcome: startOutcome(answer.status, answer.body) };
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

export interface RunnerUsage {
  status: "accruing" | "final";
  rate: string;
  billed_seconds: number;
  start?: string | null;
  end?: string | null;
  as_of?: string;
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

/** Why RelayRunner cancels a runner (DELETE /runners/{id}). */
export type CancelReason = "not_online" | "not_needed" | "job_cancelled" | "job_taken";

export async function cancelRunner(
  account: ProviderApiAccount,
  requestId: string,
  reason: CancelReason,
  fetcher: Fetch = fetch,
) {
  const path = `/runners/${requestId}`;
  let { status, body } = await call(fetcher, account, "DELETE", path, {
    body: { reason },
    timeoutMs: READ_TIMEOUT_MS,
  });
  // A provider that refuses the cancel, likely over a reason it doesn't know, gets it again without
  // one: stopping the machine matters more than the reason.
  if (status >= 400 && status < 500 && status !== 404) {
    log.error("provider_api.cancel", "provider refused a cancel, sending it without a reason", {
      provider: account.provider,
      requestId,
      reason,
      status,
      code: errorCode(body),
    });
    ({ status } = await call(fetcher, account, "DELETE", path, { timeoutMs: READ_TIMEOUT_MS }));
  }
  // 404: the provider has no such runner, which may only mean a start it hasn't finished yet.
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
  return body as RunnerUsage;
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
      // No answer in time: the provider may still have started it, so tell it to stop.
      if (!outcome.ok && answer === null)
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

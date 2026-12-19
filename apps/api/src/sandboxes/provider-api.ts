// Providers that implement RelayRunner's Provider API v1: four endpoints under the base URL it gives us (such as https://api.example.com/v1), called with a key the provider issued to RelayRunner's partner account. RelayRunner mints
// the one-job runner and the provider starts a VM with it, like any sandbox provider, except the
// account is RelayRunner's own rather than the workspace's: each workspace is an opaque `customer`
// inside it.
//
// The provider's base URL and key come from its console (provider_api); for `mock` alone, Worker
// vars stand in until the console has them. The Router asks for the runner during the pick
// (src/routing/api-provider-pick.ts) and a ProviderRunner watches it after
// (src/durable-objects/provider-runner.ts), charging a runner that took its job from its final usage
// (src/receipts.ts). Both call the provider through its adapter (src/sandboxes/provider-adapters.ts);
// the HTTP calls themselves are providerApiAdapter (providers/adapter/provider-api.ts).
import {
  cheapestFit,
  type MachinePrice,
  machinePricesOf,
  type PriceFileApi,
  pricesAt,
} from "@relayrunner/providers";
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  hasProviderApi,
  providerApiCredentials,
} from "../providers/connections/provider-api-config.ts";
import { errorMessage } from "../errors.ts";
import { readStoredPriceFiles, storedApiTerms } from "../providers/prices/listed-prices.ts";
import {
  type AdapterContext,
  type Lease,
  leaseCancelled,
  type StartResult,
} from "@relayrunner/provider-adapter";
import { providerApiAdapter } from "@relayrunner/provider-adapter/provider-api";
import type { SandboxAdapter, SandboxFailure, SandboxSpec } from "./adapter.ts";

const apiAdapter = providerApiAdapter();

export type {
  CancelReason,
  LeaseStatus as RunnerStatus,
  Usage as RunnerUsage,
  UsageLine,
} from "@relayrunner/provider-adapter";

/** What every adapter call gets: the Worker's fetch and clock. */
export const adapterContext = (): AdapterContext => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});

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

/** A job's lease, as every adapter takes it (@relayrunner/provider-adapter). */
export function leaseFor(
  spec: SandboxSpec,
  requestId: string,
  customer: string,
  now = Date.now(),
): Lease {
  return {
    leaseId: requestId,
    customer,
    // Every relay asks for Linux x64 today; os/arch from the job come with #538.
    shape: {
      os: "linux",
      arch: "x64",
      cpus: spec.cpus,
      memoryGib: Math.round(spec.memoryMiB / 1024),
    },
    github: {
      repository: spec.repo,
      ...(spec.runId !== undefined && { workflowRunId: spec.runId }),
      ...(spec.runAttempt !== undefined && { runAttempt: spec.runAttempt }),
      ...(spec.jobId ? { workflowJobId: spec.jobId } : {}),
      ...(spec.runnerName && { runnerName: spec.runnerName }),
      jitConfig: spec.jitConfig,
    },
    expiresAt: new Date(now + EXPIRES_MS).toISOString(),
    maxRuntimeSeconds: Math.floor(spec.timeoutMs / 1000),
  };
}

/** What a refused start means to the sandbox lifecycle (src/sandboxes/adapter.ts). */
export function sandboxFailure(result: StartResult & { ok: false }): SandboxFailure {
  const { refusal } = result;
  if (!refusal) return { ok: false, reason: "error", message: result.message };
  const said = ` (${refusal.detailCode ?? refusal.code})`;
  if (refusal.code === "unavailable" || refusal.code === "rate_limited")
    return { ok: false, reason: "full", message: `the provider is full${said}` };
  if (refusal.code === "unauthenticated" || refusal.code === "forbidden")
    return { ok: false, reason: "auth", message: "the provider refused our key" };
  if (refusal.code === "unsupported")
    return { ok: false, reason: "error", message: `the provider can't serve this job${said}` };
  if (refusal.code === "quota_exceeded")
    return { ok: false, reason: "error", message: `the partner account can't pay${said}` };
  return { ok: false, reason: "error", message: result.message };
}

/**
 * The Provider API facts in a provider's price file (its `api` block), as the daily check last read
 * them. Null when there's no file or block.
 */
export const providerApiTerms = (db: Db, provider: string): Promise<PriceFileApi | null> =>
  storedApiTerms(db, provider);

/** What a lease asks a machine for: os and arch, and at least these cpus and GiB of memory. */
export interface LeaseShape {
  os: string;
  arch: string;
  cpus: number;
  memoryGib: number;
}

/**
 * The listed price a lease asking for `want` gets: the cheapest machine the provider's price file
 * listed at `at` (as the daily check stored it) that fits. `misfit` when none fits; null when the
 * provider has no stored version 2 file.
 */
export async function providerLeasePrice(
  db: Db,
  provider: string,
  want: LeaseShape,
  at: number,
): Promise<{ price: MachinePrice } | { misfit: true } | null> {
  const file = (await readStoredPriceFiles(db, provider)).get(provider);
  if (!file) return null;
  const price = cheapestFit(machinePricesOf(pricesAt(file.prices, file.readAt, at)), want);
  return price ? { price } : { misfit: true };
}

/** An adapter for one Provider API provider (src/sandboxes/adapter.ts). */
export function providerApiSandbox(id: SandboxProviderId): SandboxAdapter<ProviderApiAccount> {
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
      (await providerApiSandbox(id).connected(db, workspaceId, env))
        ? Number.POSITIVE_INFINITY
        : null,
    account: async (env, db, workspaceId) => {
      const config = await providerApiSettings(env, db, id);
      if (!config) return null;
      return { provider: id, ...config, customer: await customerId(id, workspaceId) };
    },
    async start(_env, account, spec) {
      const requestId = newRequestId();
      const result = await apiAdapter.start(
        adapterContext(),
        account,
        leaseFor(spec, requestId, account.customer),
      );
      // Anything but a 202 is cancelled, so a start the provider half made is stopped.
      if (!result.ok && !leaseCancelled(result))
        await apiAdapter
          .cancel(adapterContext(), account, requestId, "not_online")
          .catch(() => undefined);
      if (!result.ok) return sandboxFailure(result);
      return { ok: true, sandboxId: requestId };
    },
    async status(_env, account, { sandboxId }) {
      try {
        const status = await apiAdapter.status(adapterContext(), account, sandboxId);
        if (status === "starting" || status === "running") return { ok: true, exitCode: null };
        return { ok: true, exitCode: status === "ended" ? 0 : 1 };
      } catch (error) {
        return { ok: false, reason: "error", message: errorMessage(error) };
      }
    },
    async stop(_env, account, { sandboxId, reason }) {
      await apiAdapter.cancel(adapterContext(), account, sandboxId, reason ?? "job_taken");
    },
  };
}

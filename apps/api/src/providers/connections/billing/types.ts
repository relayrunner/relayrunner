// What every provider adapter returns, and the HTTP plumbing they share. Each adapter talks to one
// provider's public API with the workspace's read-only token and turns its answer into these rows;
// src/providers/connections/provider-sync.ts stores them.
import type { CliRequest, CliResponse } from "@relayrunner/blacksmith-cli/protocol";
import type { NamespaceShape } from "@relayrunner/providers";

/** One job the provider ran, keyed by GitHub's job id. */
export interface JobUsage {
  jobId: string;
  runId: string | null;
  repository: string | null;
  jobName: string | null;
  runnerLabel: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  billableSeconds: number | null;
  queueSeconds: number | null;
  costUsd: number | null;
}

/** The provider's own total for one UTC day, in its own unit. */
export interface DailyUsage {
  day: Date;
  unit: string;
  quantity: number;
  costUsd: number | null;
}

/** The platform and size behind a label that doesn't say them, such as a Namespace profile. */
export type RunnerShape = NamespaceShape & { label: string };

export interface Usage {
  jobs: JobUsage[];
  days: DailyUsage[];
  /** Every such label the account has, when the provider reports them. */
  shapes?: RunnerShape[];
  /**
   * The day of the month the account's billing period starts on, from a provider that reports it.
   * Null when it didn't say this time, which keeps the day it last said.
   */
  resetDay?: number | null;
  /**
   * What stopped the adapter partway. The rows above are still right and are kept, but the next sync
   * reads the same window again.
   */
  incomplete?: Error;
}

export interface UsageWindow {
  start: Date;
  end: Date;
}

export interface BillingAdapter {
  /**
   * One cheap read that proves the token works. Names the account, and the plan it's on, when the
   * provider says.
   */
  verify(ctx: AdapterContext): Promise<{ accountName: string | null; plan?: string | null }>;
  /** Jobs and daily totals in the window. */
  usage(ctx: AdapterContext, window: UsageWindow): Promise<Usage>;
}

export interface AdapterContext {
  token: string;
  options: Record<string, string>;
  /** The workspace's GitHub account login, for a bill that splits by account. */
  account?: string;
  fetch: typeof fetch;
  /**
   * Runs a provider's own CLI in a container, for providers without a usable API (Blacksmith).
   * Missing where no container is bound, such as in tests that don't stub one.
   */
  cli?: (request: CliRequest) => Promise<CliResponse>;
}

/** The provider refused the token: it's wrong, revoked or lacks the scope. */
export class ProviderAuthError extends Error {}

/** Any other failed call. */
export class ProviderApiError extends Error {}

/** The provider asked us to slow down (429), and said when to ask again. */
export class ProviderBusyError extends ProviderApiError {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}

// How long to wait after a 429 that doesn't say.
const DEFAULT_RETRY_SECONDS = 60;

const TIMEOUT_MS = 20_000;

/** The unit of a provider's month-to-date row, kept on the first day of its month. */
export const MONTH_TOTAL_UNIT = "runner_minutes_month";

/**
 * The unit of the month-to-date row for the workspace's own GitHub account alone, from a provider
 * whose bill names each account (Ubicloud) or is for that account alone (Jog). Monthly spend
 * limits count its cost.
 */
export const ACCOUNT_MONTH_UNIT = "account_runner_minutes_month";

/** The unit of Jog's rows of what each day was charged, which spend limits add up. */
export const JOG_CHARGED_UNIT = "jobs";

/**
 * POST or GET JSON with the token as a bearer, mapping refusals to ProviderAuthError. A provider
 * with its own status codes maps them first with `statusError`.
 */
export async function requestJson<T>(
  ctx: AdapterContext,
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** Instead of the token as a bearer. */
    auth?: Record<string, string>;
    statusError?: (status: number) => Error | undefined;
  } = {},
): Promise<T> {
  // Called unbound: as `ctx.fetch(...)` the Workers runtime's fetch throws "Illegal invocation",
  // since its `this` would be the context object.
  const send = ctx.fetch;
  const response = await send(url, {
    method: init.method ?? "GET",
    headers: {
      ...(init.auth ?? { authorization: `Bearer ${ctx.token}` }),
      accept: "application/json",
      ...init.headers,
    },
    body: init.body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw init.statusError?.(response.status) ?? (await responseError(response));
  return (await response.json()) as T;
}

/** A unary Connect RPC call with JSON (https://connectrpc.com/docs/protocol). */
export function connectUnary<T>(ctx: AdapterContext, url: string, body: unknown) {
  return requestJson<T>(ctx, url, {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1" },
    body: JSON.stringify(body),
  });
}

export async function responseError(response: Response) {
  const body = (await response.text().catch(() => "")).slice(0, 200);
  const message = `${response.status} from ${new URL(response.url || "http://unknown").host}${body ? `: ${body}` : ""}`;
  if (response.status === 401 || response.status === 403) return new ProviderAuthError(message);
  if (response.status !== 429) return new ProviderApiError(message);
  // Seconds. The header can also hold a date, which no provider here sends.
  const wait = num(response.headers.get("retry-after"));
  return new ProviderBusyError(message, wait && wait > 0 ? Math.ceil(wait) : DEFAULT_RETRY_SECONDS);
}

/** A 64-bit number sent as a JSON number or string (protobuf JSON), or nothing. */
export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function date(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/** Seconds from one time to another, or null when either is missing. */
export const secondsBetween = (from: Date | null, to: Date | null) =>
  from && to ? Math.max(0, (to.getTime() - from.getTime()) / 1000) : null;

/** UTC midnight of a date. */
export const utcDay = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

// A runaway pager stops here rather than spending the Worker's subrequests.
export const MAX_PAGES = 100;

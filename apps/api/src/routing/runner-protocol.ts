// A minimal client for GitHub's self-hosted runner protocol, which has no public spec. It uses only
// fetch and WebCrypto so it runs in a Durable Object.
import { isNewerVersion } from "@relayrunner/machine-protocol";
import { and, eq, isNull } from "drizzle-orm";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";
import { type Db, schema } from "../db/index.ts";
import { GitHubError, isRateLimited, retryAfterSeconds } from "../github/github-api.ts";

export const userAgent = "relayrunner-gateway/0.1";

interface RsaParameters {
  d: string;
  dp: string;
  dq: string;
  exponent: string;
  inverseQ: string;
  modulus: string;
  p: string;
  q: string;
}

export interface JitConfig {
  runner: { AgentId: string; AgentName: string; ServerUrlV2: string };
  credentials: { Data: { ClientId: string; AuthorizationUrl: string } };
  rsa: RsaParameters;
}

export interface JobRequest {
  runner_request_id: string;
  run_service_url: string;
  billing_owner_id?: string;
  should_acknowledge?: boolean;
}

interface JobMessage {
  jobId: string;
  jobDisplayName: string;
  billingOwnerId?: string;
  plan: { planId: string };
  // The job's steps, as the runner's ActionStep JSON.
  steps?: unknown[];
  // The job's expression contexts (github, needs, ...), as PipelineContextData JSON.
  contextData?: Record<string, unknown>;
  // The job's variables. `system.github.token` is the job's own GITHUB_TOKEN.
  variables?: Record<string, { value?: string } | undefined>;
  resources: {
    endpoints: {
      name: string;
      url: string;
      authorization: { parameters: { AccessToken: string } };
    }[];
  };
}

export interface ClaimedJob {
  message: JobMessage;
  token: string;
  serviceUrl: string;
  // When GitHub handed the job over (epoch ms). It has to be answered within ANSWER_WITHIN_MS.
  claimedAt: number;
  // The job's GITHUB_TOKEN: scoped to the job's repo and the workflow's `permissions`, and revoked
  // by GitHub when the job completes. Only ever held in memory.
  githubToken?: string;
  // Where the job's steps and logs go (`system.github.results_endpoint`).
  resultsUrl?: string;
}

// The runner's Annotation contract (level is the AnnotationLevel enum by name). One with a path
// and line shows on that line of a pull request's diff.
export interface JobAnnotation {
  level: "FAILURE" | "WARNING" | "NOTICE";
  message: string;
  title?: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  startColumn?: number;
  endColumn?: number;
  isInfrastructureIssue?: boolean;
}

export type Conclusion = "succeeded" | "failed";

// GitHub ends a claimed job as failed after 10 minutes without a renewal, which we don't send. This
// leaves time for a last try at the answer and for checking whether GitHub got it.
const ANSWER_WITHIN_MS = 9 * 60_000;
// A completion with no answer after this long counts as failed, and may still have reached GitHub.
const COMPLETE_TIMEOUT_MS = 15_000;
// The wait before each new try at a completion: this, doubling, up to the most.
const COMPLETE_RETRY_MS = 500;
const COMPLETE_RETRY_MAX_MS = 15_000;
// How often a completion with annotations is sent before one with fewer is, when GitHub fails on it:
// the annotations may be why.
const ANNOTATED_TRIES = 4;

/** A runner protocol call that GitHub answered with a failure. */
class RunnerRequestError extends Error {
  readonly status: number;
  // Seconds until GitHub takes calls again, when it refused this one for its rate limit.
  readonly retryAfter: number | undefined;
  readonly rateLimited: boolean;

  constructor(message: string, response: Response) {
    super(message);
    this.status = response.status;
    this.rateLimited = isRateLimited(response);
    this.retryAfter = this.rateLimited ? retryAfterSeconds(response) : undefined;
  }
}

/** A claimed job GitHub never confirmed as completed. The cause is the last try's error. */
export class CompletionError extends Error {
  // Whether a try may have completed the job without its answer reaching us: a timeout, a dropped
  // connection or a 5xx. When false, GitHub refused every try.
  readonly maybeCompleted: boolean;
  // GitHub said it has no such job in progress, as when the run was cancelled.
  readonly jobGone: boolean;

  constructor(cause: unknown, maybeCompleted: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.maybeCompleted = maybeCompleted;
    this.jobGone = cause instanceof RunnerRequestError && cause.status === 404;
  }
}

// What a failed completion says. GitHub refusing it (a 4xx) is final for that body. Anything else
// can pass, and unless it was the rate limit, GitHub may have completed the job all the same.
function completionFailure(error: unknown) {
  if (!(error instanceof RunnerRequestError)) return { retry: true, maybeCompleted: true };
  if (error.rateLimited) return { retry: true, maybeCompleted: false };
  const failed = error.status >= 500 || error.status === 408;
  return { retry: failed, maybeCompleted: failed };
}

const decodeText = (bytes: ArrayBuffer | Uint8Array) =>
  new TextDecoder().decode(bytes).replace(/^﻿/, "");
const base64Bytes = (value: string) =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const toBase64Url = (value: string) =>
  value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytesToBase64Url = (bytes: ArrayBuffer | Uint8Array) =>
  toBase64Url(btoa(String.fromCharCode(...new Uint8Array(bytes))));
const jsonToBase64Url = (value: unknown) =>
  bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
const join = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path}`;

export function decodeJitConfig(encoded: string): JitConfig {
  const files = JSON.parse(decodeText(base64Bytes(encoded))) as Record<string, string>;
  const read = <T>(name: string) => JSON.parse(decodeText(base64Bytes(files[name]))) as T;
  return {
    runner: read<JitConfig["runner"]>(".runner"),
    credentials: read<JitConfig["credentials"]>(".credentials"),
    rsa: read<RsaParameters>(".credentials_rsaparams"),
  };
}

function signingKey(rsa: RsaParameters) {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "RSA",
      n: toBase64Url(rsa.modulus),
      e: toBase64Url(rsa.exponent),
      d: toBase64Url(rsa.d),
      p: toBase64Url(rsa.p),
      q: toBase64Url(rsa.q),
      dp: toBase64Url(rsa.dp),
      dq: toBase64Url(rsa.dq),
      qi: toBase64Url(rsa.inverseQ),
    },
    { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export class RunnerClient {
  private readonly jit: JitConfig;
  private readonly version: string;
  private accessToken: string | undefined;
  private accessTokenExpires = 0;
  private sessionId: string | undefined;

  // GitHub refuses to send jobs to a runner that reports an old version, so `version` has to be a
  // recent official release. With updates disabled (see poll), github.com keeps sending jobs to a
  // version for 63 days after a newer one comes out, so an hour-old lookup is fine.
  constructor(jit: JitConfig, version: string) {
    this.jit = jit;
    this.version = version;
  }

  private async token() {
    if (this.accessToken && this.accessTokenExpires > Date.now() + 60_000) return this.accessToken;
    const { ClientId: clientId, AuthorizationUrl: authorizationUrl } = this.jit.credentials.Data;
    const issuedAt = Math.floor(Date.now() / 1000) - 30;
    const unsigned = `${jsonToBase64Url({ alg: "PS256", typ: "JWT" })}.${jsonToBase64Url({
      sub: clientId,
      iss: clientId,
      aud: authorizationUrl,
      jti: crypto.randomUUID(),
      nbf: issuedAt,
      iat: issuedAt,
      exp: issuedAt + 300,
    })}`;
    const signature = await crypto.subtle.sign(
      { name: "RSA-PSS", saltLength: 32 },
      await signingKey(this.jit.rsa),
      new TextEncoder().encode(unsigned),
    );
    const response = await fetch(authorizationUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        accept: "application/json",
        "user-agent": userAgent,
      },
      body: new URLSearchParams({
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: `${unsigned}.${bytesToBase64Url(signature)}`,
        grant_type: "client_credentials",
      }),
    });
    if (!response.ok) throw new Error(`Token request failed with status ${response.status}.`);
    const { access_token: token, expires_in: expiresIn = 300 } = (await response.json()) as {
      access_token: string;
      expires_in?: number;
    };
    this.accessToken = token;
    this.accessTokenExpires = Date.now() + expiresIn * 1000;
    return token;
  }

  private async request<T>(
    method: string,
    url: string,
    options: { body?: unknown; signal?: AbortSignal } = {},
  ) {
    const response = await this.send(method, url, { ...options, token: await this.token() });
    const text = await response.text();
    return (text ? JSON.parse(text.replace(/^﻿/, "")) : null) as T;
  }

  // Answers with GitHub's response once it's a success, its body unread.
  private async send(
    method: string,
    url: string,
    { body, token, signal }: { body?: unknown; token: string; signal?: AbortSignal },
  ) {
    const response = await fetch(url, {
      method,
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": userAgent,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.ok) return response;
    // The status decides what follows, so a body that can't be read doesn't hide it.
    const text = await response.text().catch(() => "");
    throw new RunnerRequestError(
      `${method} ${new URL(url).pathname} failed with status ${response.status}: ${text.slice(0, 300)}`,
      response,
    );
  }

  private query() {
    if (!this.sessionId) throw new Error("Open a session first.");
    return new URLSearchParams({
      sessionId: this.sessionId,
      status: "Online",
      runnerVersion: this.version,
      os: "Linux",
      architecture: "X64",
    });
  }

  async openSession() {
    const { AgentId: id, AgentName: name } = this.jit.runner;
    const session = await this.request<{ sessionId: string }>(
      "POST",
      join(this.jit.runner.ServerUrlV2, "session"),
      {
        body: {
          ownerName: userAgent,
          agent: {
            id: Number(id),
            name,
            version: this.version,
            osDescription: "Cloudflare Workers",
          },
          useFipsEncryption: false,
        },
      },
    );
    this.sessionId = session.sessionId;
  }

  // Long-polls once. Returns null when the poll ends without a job.
  async poll(signal?: AbortSignal) {
    const query = this.query();
    query.set("disableUpdate", "true");
    const message = await this.request<{
      messageType: string;
      body: string;
      iv?: string;
    } | null>("GET", join(this.jit.runner.ServerUrlV2, `message?${query}`), {
      signal,
    });
    if (!message) return null;
    if (message.messageType !== "RunnerJobRequest") {
      // Anything else (e.g. a broker migration) is dropped. Log its type, never its body, so a new
      // message from GitHub doesn't leave the runner idle with no trace.
      log.warn("runner.poll_message_dropped", "runner poll message dropped", {
        messageType: message.messageType,
        runner: this.jit.runner.AgentName,
      });
      return null;
    }
    if (message.iv) throw new Error("Encrypted job messages are not supported.");
    return JSON.parse(message.body) as JobRequest;
  }

  async claim(request: JobRequest): Promise<ClaimedJob> {
    if (request.should_acknowledge !== false) {
      await this.request("POST", join(this.jit.runner.ServerUrlV2, `acknowledge?${this.query()}`), {
        body: { runnerRequestId: request.runner_request_id },
      });
    }
    const claimedAt = Date.now();
    const message = await this.request<JobMessage>(
      "POST",
      join(request.run_service_url, "acquirejob"),
      {
        body: {
          jobMessageId: request.runner_request_id,
          runnerOS: "Linux",
          billingOwnerId: request.billing_owner_id,
        },
      },
    );
    const connection = message.resources.endpoints.find(
      (endpoint) => endpoint.name === "SystemVssConnection",
    );
    if (!connection) throw new Error("The job message has no system connection.");
    return {
      message,
      token: connection.authorization.parameters.AccessToken,
      serviceUrl: connection.url,
      claimedAt,
      githubToken: message.variables?.["system.github.token"]?.value || undefined,
      resultsUrl: message.variables?.["system.github.results_endpoint"]?.value || undefined,
    };
  }

  /**
   * Finishes the job. `error` becomes a failure annotation on the run, as a step's `::error::`
   * would, so the reason shows on the run's summary page. `annotations` follow it, such as a lint
   * problem per file and line. If GitHub turns the annotations down, the job still completes with
   * only the error, or with none, rather than being left running.
   *
   * Only this claim can finish the job, so the same request is sent again while GitHub is down,
   * unreachable or limiting calls, until ANSWER_WITHIN_MS after the claim. Returns once GitHub
   * confirms it, and throws a CompletionError when it never does.
   */
  async complete(
    job: ClaimedJob,
    conclusion: Conclusion,
    {
      outputs = {},
      error,
      annotations = [],
    }: {
      outputs?: Record<string, string>;
      error?: string;
      annotations?: JobAnnotation[];
    } = {},
  ) {
    const url = join(job.serviceUrl, "completejob");
    const body = {
      planId: job.message.plan.planId,
      jobId: job.message.jobId,
      conclusion,
      outputs: Object.fromEntries(
        Object.entries(outputs).map(([name, value]) => [name, { value, isSecret: false }]),
      ),
      billingOwnerId: job.message.billingOwnerId,
    };
    // Each one sends less: everything, then only the error, then nothing.
    const reason = error ? [failureAnnotation(error)] : [];
    const less = [
      ...(annotations.length ? [[...reason, ...annotations]] : []),
      ...(reason.length ? [reason] : []),
      undefined,
    ];
    const deadline = job.claimedAt + ANSWER_WITHIN_MS;
    let maybeCompleted = false;
    let last: unknown;
    for (const annotations of less) {
      for (let tries = 1; ; tries++) {
        try {
          return await this.sendCompletion(url, job.token, { ...body, annotations });
        } catch (error) {
          last = error;
          const failure = completionFailure(error);
          maybeCompleted ||= failure.maybeCompleted;
          if (!failure.retry) break;
          if (annotations && failure.maybeCompleted && tries >= ANNOTATED_TRIES) break;
          const backoff = Math.min(COMPLETE_RETRY_MS * 2 ** (tries - 1), COMPLETE_RETRY_MAX_MS);
          const limit = error instanceof RunnerRequestError ? (error.retryAfter ?? 0) * 1000 : 0;
          const delay = Math.max(backoff * (0.75 + Math.random() / 2), limit);
          if (Date.now() + delay >= deadline) break;
          log.warn("runner.completion_retried", "job completion failed; retrying", {
            tries,
            waitMs: Math.round(delay),
            error: errorMessage(error),
          });
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw new CompletionError(last, maybeCompleted);
  }

  private async sendCompletion(url: string, token: string, body: unknown) {
    await withTimeout(COMPLETE_TIMEOUT_MS, async (signal) => {
      const response = await this.send("POST", url, { body, token, signal });
      // A success is all there is to know, so a body that breaks off changes nothing.
      await response.body?.cancel().catch(() => {});
    });
  }

  // A session left open makes the next attempt with this runner fail with a 409.
  async closeSession() {
    if (!this.sessionId) return;
    await this.request(
      "DELETE",
      join(this.jit.runner.ServerUrlV2, `session?sessionId=${this.sessionId}`),
    );
    this.sessionId = undefined;
  }
}

const POLL_TIMEOUT_MS = 60_000;

// Not AbortSignal.timeout: its timer can't be cancelled, so after a call that returns early it keeps
// the Durable Object awake, and billed, for the rest of the time.
async function withTimeout<T>(ms: number, call: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The request timed out.", "TimeoutError")),
    ms,
  );
  try {
    return await call(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Long-polls until GitHub offers the runner a job, or `waitMs` passes (null). */
export async function waitForJob(
  client: Pick<RunnerClient, "poll">,
  waitMs: number,
  pollTimeoutMs = POLL_TIMEOUT_MS,
) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const request = await withTimeout(pollTimeoutMs, (signal) => client.poll(signal));
      if (request) return request;
    } catch (error) {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
    }
  }
  return null;
}

const RELEASES_LATEST_URL = "https://github.com/actions/runner/releases/latest";
/** How long an isolate uses a version before reading it again. */
export const RUNNER_VERSION_TTL_MS = 60 * 60 * 1000;
/** A slower lookup gives up and falls back, so a stalled github.com can't hold up a pick. */
const RUNNER_VERSION_TIMEOUT_MS = 5_000;
/** The hourly cron task that saves the releases (src/index.ts, src/machines/runner-releases.ts). */
export const RUNNER_RELEASES_SYNC = "syncRunnerReleases";
/** Once that task has failed for this long, the saved releases may be behind. */
export const SYNC_STALLED_MS = 24 * 60 * 60 * 1000;

type KnownVersion = { version: string; fetchedAt: number };
// This isolate's copy, kept past its TTL as the last known version.
let known: KnownVersion | undefined;

/** For tests: forget the version this isolate looked up. */
export function resetRunnerVersionCache() {
  known = undefined;
}

async function fetchLatestRunnerVersion() {
  const response = await fetch(RELEASES_LATEST_URL, {
    redirect: "manual",
    headers: { "user-agent": userAgent },
    signal: AbortSignal.timeout(RUNNER_VERSION_TIMEOUT_MS),
  });
  const version = response.headers.get("location")?.match(/\/tag\/v([\d.]+)$/)?.[1];
  if (!version)
    throw new GitHubError(
      response.status,
      `Could not find the latest runner version. Status ${response.status}.`,
    );
  return version;
}

/**
 * The newest actions/runner release, which RunnerClient reports to GitHub. Read at most once an
 * hour per isolate, from the releases the hourly cron saves in D1 (src/machines/runner-releases.ts),
 * so a pick doesn't wait on github.com. A version up to a few hours old costs nothing: GitHub keeps
 * sending jobs to an older runner for weeks after a newer release (see RunnerClient).
 *
 * github.com is asked only when D1 has no release (a new deployment before its first cron run),
 * can't be read, or may be behind because the cron has failed for over SYNC_STALLED_MS. The higher
 * of the two versions is used. When github.com fails or takes longer than
 * RUNNER_VERSION_TIMEOUT_MS, the saved version is used, or else the last one this isolate knew.
 */
export async function latestRunnerVersion({
  db,
  now = Date.now(),
}: { db?: Db; now?: number } = {}) {
  if (known && now - known.fetchedAt < RUNNER_VERSION_TTL_MS) return known.version;
  const saved = db ? await savedReleases(db) : undefined;
  const stalled =
    saved?.syncFailingSince !== undefined && now - saved.syncFailingSince > SYNC_STALLED_MS;
  let version = saved?.newest;
  if (!version || stalled) {
    try {
      const latest = await fetchLatestRunnerVersion();
      if (!version || isNewerVersion(latest, version)) version = latest;
    } catch (error) {
      if (!version && !known) throw error;
      log.warn("runner.version_lookup_failed", "using the last known runner version", {
        version: version ?? known!.version,
        ...(!version && { ageMinutes: Math.round((now - known!.fetchedAt) / 60_000) }),
        error: errorMessage(error),
      });
      // With nothing saved, the next pick asks github.com again.
      if (!version) return known!.version;
    }
  }
  known = { version, fetchedAt: now };
  return version;
}

// What the cron saved: the highest release, and since when its task has been failing, if it is.
// Nothing when D1 can't be read.
async function savedReleases(db: Db) {
  try {
    const rows = await db
      .select({
        version: schema.runnerRelease.version,
        syncFailingSince: schema.healthIssue.firstFailedAt,
      })
      .from(schema.runnerRelease)
      .leftJoin(
        schema.healthIssue,
        and(
          eq(schema.healthIssue.key, `cron:${RUNNER_RELEASES_SYNC}`),
          isNull(schema.healthIssue.clearedAt),
        ),
      );
    // The highest, not the latest published: a patch to an older line can come out later.
    let newest: string | undefined;
    for (const { version } of rows) {
      if (!newest || isNewerVersion(version, newest)) newest = version;
    }
    return { newest, syncFailingSince: rows[0]?.syncFailingSince?.getTime() };
  } catch (error) {
    log.warn("runner.saved_release_unreadable", "couldn't read the saved runner releases", {
      error: errorMessage(error),
    });
    return undefined;
  }
}

export function failureAnnotation(message: string): JobAnnotation {
  return { level: "FAILURE", message, isInfrastructureIssue: false };
}

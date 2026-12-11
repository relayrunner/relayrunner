// The Router step for Provider API providers (API_PROVIDER_IDS): asks the provider for a runner
// during the pick and waits for its answer, so a provider that can't take the job is skipped right
// away instead of after the job queued on its label.
//
// A pick that gets a 202 answers the label; the runner's DO (src/durable-objects/provider-runner.ts)
// then watches for it to come online, cancels it if it doesn't, and reads its usage once it's done.
// Any other answer, or none in START_BUDGET_MS, skips the step with `refused`.
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { log } from "../log.ts";
import { mintRepoFirst } from "./repo-runner.ts";
import { memoryFor, SANDBOX_TIMEOUT_MS } from "./sandbox-runner.ts";
import { newRouteId, type ProviderRefusal } from "./routing.ts";
import { sandboxLabel } from "@relayrunner/providers/sandbox";
import {
  newRequestId,
  providerApiAdapter,
  type ProviderApiAccount,
  startRunner,
} from "../sandboxes/provider-api.ts";
import { recordRequest, updateRequest } from "../sandboxes/provider-api-store.ts";
import type { SandboxSpec } from "../sandboxes/adapter.ts";

/** The job a pick asks a runner for. */
export interface ApiPickJob {
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  repo: string;
  runId: number;
  runAttempt: number;
}

/** What the runner's DO needs to watch a runner the provider accepted. */
export interface TrackedRunner extends ApiPickJob {
  provider: SandboxProviderId;
  requestId: string;
  label: string;
  runnerId: number;
  scope: RunnerScope;
  rate: string;
  acceptedAt: number;
}

/** Why a runner that never got going is cancelled: no answer to the start in time. */
export interface NoAnswer extends ApiPickJob {
  provider: SandboxProviderId;
  requestId: string;
  label: string;
}

export interface ApiPickDeps {
  token: (installationId: number) => Promise<string>;
  track: (runner: TrackedRunner) => Promise<void>;
  cancelUnanswered: (runner: NoAnswer) => Promise<void>;
  account?: (env: Env, db: Db, workspaceId: string) => Promise<ProviderApiAccount | null>;
  mint?: typeof mintRepoFirst;
  start?: typeof startRunner;
  removeRunner?: typeof deleteRunner;
  now?: () => number;
}

/** What a refused POST /runners means to the Router: an outcome, and the code the provider gave. */
export function startRefusal(status: number | null, body: unknown): ProviderRefusal {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  const withCode = typeof code === "string" && code ? { code } : {};
  if (status === null) return { outcome: "no_answer" };
  if (status === 429 || status === 503) return { outcome: "full", ...withCode };
  if (status === 422) return { outcome: "cannot_serve", ...withCode };
  if (status === 402) return { outcome: "payment_required", ...withCode };
  if (status === 401 || status === 403) return { outcome: "unauthorized", ...withCode };
  // A 2xx without a rate is a broken answer, not an acceptance.
  return {
    outcome: "failed",
    ...(status >= 200 && status < 300 ? {} : { code: `${status}` }),
    ...withCode,
  };
}

/**
 * Asks an API provider for a runner for the job: the label it runs on once the provider answers 202,
 * `refused` when it doesn't, or null when RelayRunner has no base URL and key for the provider.
 */
export async function apiProviderPick(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
  job: ApiPickJob,
  cpus: number,
  deps: ApiPickDeps,
): Promise<string | { refused: ProviderRefusal } | null> {
  const now = deps.now ?? Date.now;
  const account = await (deps.account ?? providerApiAdapter(provider).account)(
    env,
    db,
    job.workspaceId,
  ).catch(() => null);
  if (!account) return null;
  const label = sandboxLabel(provider, cpus, newRouteId());
  const requestId = newRequestId();
  const fields = { provider, requestId, label, workspaceId: job.workspaceId, repo: job.repo };
  const pickedAt = now();

  let token: string;
  let minted: Awaited<ReturnType<typeof mintRepoFirst>>;
  try {
    token = await deps.token(job.installationId);
    // On the job's repo like every runner RelayRunner mints, named by the label so it's unique
    // before GitHub names the job.
    minted = await (deps.mint ?? mintRepoFirst)(
      token,
      job.repo,
      { name: label, labels: [label] },
      {
        fallbackScope: () => installationRunnerScope(db, job.installationId, job.repo),
        log: { msg: "provider runner registered on the org", ...fields },
      },
    );
  } catch (error) {
    // No runner to offer: the provider was never asked.
    log.warn("provider_api.start", "couldn't mint a runner for the provider", {
      ...fields,
      error: errorMessage(error),
    });
    return { refused: { outcome: "failed", code: "runner_unavailable" } };
  }

  const spec: SandboxSpec = {
    jitConfig: minted.jit.encodedJitConfig,
    cpus,
    memoryMiB: memoryFor(cpus),
    timeoutMs: SANDBOX_TIMEOUT_MS,
    docker: true,
    cache: null,
    workspaceId: job.workspaceId,
    jobId: 0,
    repo: job.repo,
    runId: job.runId,
    runAttempt: job.runAttempt,
  };
  await recordRequest(db, {
    requestId,
    provider,
    workspaceId: job.workspaceId,
    repositoryId: job.repositoryId,
    repo: job.repo,
    runId: job.runId,
    runAttempt: job.runAttempt,
    label,
    githubRunnerId: minted.jit.runnerId,
    cpus,
    memoryGb: Math.round(spec.memoryMiB / 1024),
    maxRuntimeSeconds: Math.floor(spec.timeoutMs / 1000),
    customer: account.customer,
    state: "requested",
    requestedAt: new Date(pickedAt),
  }).catch((error: unknown) =>
    log.warn("provider_api.record_failed", "couldn't record a runner request", {
      ...fields,
      error: errorMessage(error),
    }),
  );

  const { answer, outcome } = await (deps.start ?? startRunner)(account, spec, { requestId });
  const answeredAt = now();
  const waitMs = answeredAt - pickedAt;
  if (outcome.ok) {
    await updateRequest(db, requestId, {
      state: "accepted",
      rate: outcome.rate,
      answeredAt: new Date(answeredAt),
    });
    await deps.track({
      ...job,
      provider,
      requestId,
      label,
      runnerId: minted.jit.runnerId,
      scope: minted.scope,
      rate: outcome.rate,
      acceptedAt: answeredAt,
    });
    log.info("provider_api.start", "provider accepted a runner", {
      ...fields,
      status: answer?.status,
      rate: outcome.rate,
      waitMs,
    });
    return label;
  }

  const refused = startRefusal(answer?.status ?? null, answer?.body ?? null);
  // The runner never gets a job: drop it now rather than leave it registered.
  await (deps.removeRunner ?? deleteRunner)(token, minted.scope, minted.jit.runnerId).catch(
    () => undefined,
  );
  await updateRequest(db, requestId, {
    state: "refused",
    refusal: refused.code ? `${refused.outcome}:${refused.code}` : refused.outcome,
    ...(answer && { answeredAt: new Date(answeredAt) }),
  });
  // No answer: the provider may have started it anyway, so it's told to stop (and retried).
  if (refused.outcome === "no_answer")
    await deps.cancelUnanswered({ ...job, provider, requestId, label }).catch((error: unknown) =>
      log.warn("provider_api.cancel", "couldn't queue a cancel", {
        ...fields,
        error: errorMessage(error),
      }),
    );
  log.info("provider_api.start", "provider refused a runner", {
    ...fields,
    status: answer?.status ?? null,
    outcome: refused.outcome,
    code: refused.code,
    waitMs,
  });
  return { refused };
}

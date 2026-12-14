// The Router step for Provider API providers (API_PROVIDER_IDS): asks the provider for a runner
// during the pick and waits for its answer, so a provider that can't take the job is skipped right
// away instead of after the job queued on its label.
//
// The Router mints the one-job runner (it holds the workspace's GitHub token) and hands it to the
// label's ProviderRunner (src/durable-objects/provider-runner.ts), which records the request,
// calls POST /runners and owns the runner from then on. A 202 answers the label; any other answer,
// or none in START_BUDGET_MS, skips the step with `refused`.
import type { SandboxProviderId } from "@relayrunner/providers/sandbox";
import { sandboxLabel } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { log } from "../log.ts";
import { mintRepoFirst } from "./repo-runner.ts";
import { newRouteId, type ProviderRefusal } from "./routing.ts";
import { providerApiAdapter, type ProviderApiAccount } from "../sandboxes/provider-api.ts";

/** The job a label was picked for, and the size picked. */
export interface LabelJob {
  provider: SandboxProviderId;
  label: string;
  cpus: number;
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  repo: string;
  runId: number;
  runAttempt: number;
}

/** A one-job GitHub runner minted for the label. The JIT config is never stored. */
export interface MintedRunner {
  runnerId: number;
  scope: RunnerScope;
  jitConfig: string;
}

export type StartAnswer = { ok: true; rate: string } | { ok: false; refused: ProviderRefusal };

/** A queue-time route's answer: the hold fits and the label is kept, or why not. */
export type RouteAnswer = { ok: true } | { ok: false; refused: ProviderRefusal };

/** Mints a one-job runner on the label, registered on the job's repo like every RelayRunner runner. */
export async function mintLabelRunner(
  db: Db,
  token: string,
  job: Pick<LabelJob, "installationId" | "repo" | "label">,
  name: string,
  mint: typeof mintRepoFirst = mintRepoFirst,
): Promise<MintedRunner> {
  const minted = await mint(
    token,
    job.repo,
    { name, labels: [job.label] },
    {
      fallbackScope: () => installationRunnerScope(db, job.installationId, job.repo),
      log: { msg: "provider runner registered on the org", label: job.label },
    },
  );
  return {
    runnerId: minted.jit.runnerId,
    scope: minted.scope,
    jitConfig: minted.jit.encodedJitConfig,
  };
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

// After this many failures in a row (no answer, an error, a refused key), the Router stops asking
// the provider for a while, so an outage doesn't cost every pick the 10-second wait.
const BACKOFF_AFTER = 3;
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/** Failures in a row per provider, in the Router's memory: lost on restart, which is fine. */
export class ProviderBackoff {
  private state = new Map<string, { failures: number; until: number }>();

  blocked(provider: string, now = Date.now()) {
    return (this.state.get(provider)?.until ?? 0) > now;
  }

  record(provider: string, refused: ProviderRefusal | null, now = Date.now()) {
    const failed =
      refused !== null &&
      (refused.outcome === "no_answer" ||
        refused.outcome === "failed" ||
        refused.outcome === "unauthorized");
    if (!failed) {
      this.state.delete(provider);
      return;
    }
    const failures = (this.state.get(provider)?.failures ?? 0) + 1;
    const over = failures - BACKOFF_AFTER;
    const until = over >= 0 ? now + Math.min(BACKOFF_FIRST_MS * 2 ** over, BACKOFF_MAX_MS) : 0;
    this.state.set(provider, { failures, until });
  }
}

export interface ApiPickDeps {
  token: (installationId: number) => Promise<string>;
  /** The label's ProviderRunner: records the request, calls the provider, owns the runner. */
  start: (job: LabelJob, runner: MintedRunner) => Promise<StartAnswer>;
  backoff: ProviderBackoff;
  /**
   * Queue-time provisioning: the label's ProviderRunner holds the money and keeps the label, and
   * asks the provider only once GitHub queues the job. Without it, the provider is asked now.
   */
  route?: (job: LabelJob) => Promise<RouteAnswer>;
  /** Whether the workspace's balance covers the lease's hold, checked before minting a runner. */
  fits?: (provider: SandboxProviderId, workspaceId: string) => Promise<boolean>;
  account?: (env: Env, db: Db, workspaceId: string) => Promise<ProviderApiAccount | null>;
  mint?: typeof mintRepoFirst;
  removeRunner?: typeof deleteRunner;
  now?: () => number;
}

/**
 * Asks an API provider for a runner for the job: the label it runs on once the provider answers 202,
 * `refused` when it doesn't, or null when RelayRunner has no base URL and key for the provider.
 */
export async function apiProviderPick(
  env: Env,
  db: Db,
  provider: SandboxProviderId,
  job: Omit<LabelJob, "provider" | "label" | "cpus">,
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
  if (deps.backoff.blocked(provider, now()))
    return { refused: { outcome: "failed", code: "backing_off" } };
  // The ProviderRunner places the hold for real; this only saves minting a runner nobody can pay
  // for. A check that fails leaves the decision to the ProviderRunner.
  if (deps.fits && !(await deps.fits(provider, job.workspaceId).catch(() => true)))
    return { refused: { outcome: "balance_low" } };
  const label = sandboxLabel(provider, cpus, newRouteId());
  const picked: LabelJob = { ...job, provider, label, cpus };
  const fields = { provider, label, workspaceId: job.workspaceId, repo: job.repo };
  const pickedAt = now();

  // Queue-time: no runner and no provider call yet. A route that can't be kept skips the step.
  if (deps.route) {
    const routed = await deps.route(picked).catch((error: unknown): RouteAnswer => {
      log.warn("provider_api.route", "couldn't keep a route", {
        ...fields,
        error: errorMessage(error),
      });
      return { ok: false, refused: { outcome: "failed", code: "route_failed" } };
    });
    return routed.ok ? label : { refused: routed.refused };
  }

  let token: string;
  let runner: MintedRunner;
  try {
    token = await deps.token(job.installationId);
    runner = await mintLabelRunner(db, token, picked, label, deps.mint);
  } catch (error) {
    // No runner to offer: the provider was never asked.
    log.warn("provider_api.start", "couldn't mint a runner for the provider", {
      ...fields,
      error: errorMessage(error),
    });
    return { refused: { outcome: "failed", code: "runner_unavailable" } };
  }

  const answer = await deps.start(picked, runner).catch((error: unknown): StartAnswer => {
    // The ProviderRunner keeps its own record of the call, and cancels anything it started.
    log.warn("provider_api.start", "provider runner call failed", {
      ...fields,
      error: errorMessage(error),
    });
    return { ok: false, refused: { outcome: "failed", code: "start_failed" } };
  });
  deps.backoff.record(provider, answer.ok ? null : answer.refused, now());
  if (answer.ok) return label;
  // The runner never gets a job: drop it now rather than leave it registered.
  await (deps.removeRunner ?? deleteRunner)(token, runner.scope, runner.runnerId).catch(
    () => undefined,
  );
  log.info("provider_api.start", "provider refused a runner", {
    ...fields,
    outcome: answer.refused.outcome,
    code: answer.refused.code,
    waitMs: now() - pickedAt,
  });
  return { refused: answer.refused };
}

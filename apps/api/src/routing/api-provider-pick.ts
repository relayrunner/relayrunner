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
import type { RunnerScope } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { log } from "../log.ts";
import { mintRepoFirst } from "./repo-runner.ts";
import { newRouteId, type ProviderRefusal } from "./routing.ts";
import {
  apiError,
  providerApiAdapter,
  type ProviderApiAccount,
} from "../sandboxes/provider-api.ts";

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

export type StartAnswer = { ok: true; priceKey: string } | { ok: false; refused: ProviderRefusal };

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

/**
 * What a refused POST /runners means to the Router: an outcome, and the code the provider gave
 * (its detail_code when it names one). A 2xx is only here when it named a rate we didn't offer.
 */
export function startRefusal(status: number | null, body: unknown): ProviderRefusal {
  if (status === null) return { outcome: "no_answer" };
  if (status >= 200 && status < 300) return { outcome: "failed", code: "rate_not_accepted" };
  const error = apiError(status, body);
  const code = { code: error.detailCode ?? error.code };
  if (error.code === "unavailable" || error.code === "rate_limited")
    return { outcome: "full", ...code };
  if (error.code === "unsupported") return { outcome: "cannot_serve", ...code };
  if (error.code === "quota_exceeded") return { outcome: "payment_required", ...code };
  if (error.code === "unauthenticated" || error.code === "forbidden")
    return { outcome: "unauthorized", ...code };
  return { outcome: "failed", ...code };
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
  /**
   * The label's ProviderRunner: holds the money and keeps the label, and asks the provider only
   * once GitHub queues the job.
   */
  route: (job: LabelJob) => Promise<RouteAnswer>;
  backoff: ProviderBackoff;
  /** Whether the workspace's balance covers the lease's hold, checked before routing. */
  fits?: (provider: SandboxProviderId, workspaceId: string) => Promise<boolean>;
  account?: (env: Env, db: Db, workspaceId: string) => Promise<ProviderApiAccount | null>;
  now?: () => number;
}

/**
 * Routes the job to an API provider: the label it runs on once the label's ProviderRunner holds the
 * lease's money, `refused` when it can't, or null when RelayRunner has no base URL and key for the
 * provider. The provider itself is asked when GitHub queues the job.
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
  // The ProviderRunner places the hold for real; this only saves waking it for a lease nobody can
  // pay for. A check that fails leaves the decision to the ProviderRunner.
  if (deps.fits && !(await deps.fits(provider, job.workspaceId).catch(() => true)))
    return { refused: { outcome: "balance_low" } };
  const label = sandboxLabel(provider, cpus, newRouteId());
  const picked: LabelJob = { ...job, provider, label, cpus };
  const fields = { provider, label, workspaceId: job.workspaceId, repo: job.repo };

  // No runner and no provider call yet: those wait for GitHub to queue the job.
  const routed = await deps.route(picked).catch((error: unknown): RouteAnswer => {
    log.warn("provider_api.route", "couldn't keep a route", {
      ...fields,
      error: errorMessage(error),
    });
    return { ok: false, refused: { outcome: "failed", code: "route_failed" } };
  });
  return routed.ok ? label : { refused: routed.refused };
}

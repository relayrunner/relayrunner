// The Router step for lease providers (isLeaseProvider): Provider API providers, and hosted runner
// clouds used through the balance with their adapter. At the pick it mints nothing and calls no
// provider: the label's ProviderRunner (src/durable-objects/provider-runner.ts) prices the lease and
// places its balance hold, and a hold that doesn't fit skips the step right away.
//
// Once GitHub queues the job on the label, the ProviderRunner mints the one-job runner, asks the
// provider to start it, and owns it from then on. A start the provider refuses then ends the job
// and re-runs its relay on the next runner in the order.
import { sandboxLabel } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import type { RunnerScope } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { log } from "../log.ts";
import { mintRepoFirst } from "./repo-runner.ts";
import { newRouteId, type ProviderRefusal } from "./routing.ts";
import type { StartResult } from "@relayrunner/provider-adapter";
import { providerConnection } from "../providers/compute/adapters.ts";

/** The job a label was picked for, and the size picked. */
export interface LabelJob {
  // POOL_KEY for the balance pool, whose requests each name the provider they went to.
  provider: string;
  // The balance pool's providers for this job, cheapest first once its ProviderRunner priced them.
  pool?: string[];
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

export type StartAnswer =
  | { ok: true; priceKey: string }
  // retryAfterSeconds: how long the provider said to wait before asking again, when it said.
  | { ok: false; refused: ProviderRefusal; retryAfterSeconds?: number | null };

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
 * What a refused start means to the Router: an outcome, and the code the provider gave (its
 * detail_code when it names one).
 */
export function startRefusal(result: StartResult & { ok: false }): ProviderRefusal {
  const error = result.refusal;
  if (!error) return { outcome: "no_answer" };
  const code = { code: error.detailCode ?? error.code };
  if (error.code === "unavailable" || error.code === "rate_limited")
    return { outcome: "full", ...code };
  if (error.code === "unsupported") return { outcome: "cannot_serve", ...code };
  if (error.code === "quota_exceeded") return { outcome: "payment_required", ...code };
  if (error.code === "unauthenticated" || error.code === "forbidden")
    return { outcome: "unauthorized", ...code };
  return { outcome: "failed", ...code };
}

// After this many failures in a row (no answer, an error, a refused key), the Router skips the
// provider for a while.
const BACKOFF_AFTER = 3;
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;
// A provider that says it's full (a start limit, no ready machine) is skipped at once, for the wait
// it names, or this long when it names none.
const FULL_WAIT_MS = 30_000;

export interface BackoffState {
  failures: number;
  until: number;
  // The code of the full answer that set `until`, when one did.
  full?: string;
}

/**
 * Per provider, in the Router's memory (lost on restart, which is fine): failures in a row, and
 * until when the Router skips it. A full provider (a start or concurrency limit, no ready machine)
 * is skipped for the wait it gave, up to ten minutes, so jobs go on to the next step instead of
 * being sent there to be refused when GitHub queues them. A refusal for one job's size or plan
 * (cannot_serve, payment_required) says nothing about the next job, so it clears the count.
 */
export class ProviderBackoff {
  private state: Map<string, BackoffState>;

  /** `saved`: what entries() gave, for a backoff that outlives the memory it's in. */
  constructor(saved: [string, BackoffState][] = []) {
    this.state = new Map(saved);
  }

  entries() {
    return [...this.state];
  }

  blocked(provider: string, now = Date.now()) {
    return (this.state.get(provider)?.until ?? 0) > now;
  }

  /** Why the Router skips the provider now: still full, or backing off after failures. */
  skipReason(provider: string): ProviderRefusal {
    const full = this.state.get(provider)?.full;
    return full !== undefined
      ? { outcome: "full", code: full }
      : { outcome: "failed", code: "backing_off" };
  }

  record(
    provider: string,
    refused: ProviderRefusal | null,
    now = Date.now(),
    retryAfterSeconds?: number | null,
  ) {
    if (refused === null) {
      this.state.delete(provider);
      return;
    }
    const failures = this.state.get(provider)?.failures ?? 0;
    if (refused.outcome === "full") {
      const said =
        typeof retryAfterSeconds === "number" && retryAfterSeconds >= 0
          ? retryAfterSeconds * 1000
          : FULL_WAIT_MS;
      const until = now + Math.min(said, BACKOFF_MAX_MS);
      const current = this.state.get(provider);
      if (current && current.until > until) return;
      this.state.set(provider, {
        failures,
        until,
        full: refused.code ?? "full",
      });
      return;
    }
    if (
      refused.outcome !== "no_answer" &&
      refused.outcome !== "failed" &&
      refused.outcome !== "unauthorized"
    ) {
      this.state.delete(provider);
      return;
    }
    const over = failures + 1 - BACKOFF_AFTER;
    const until = over >= 0 ? now + Math.min(BACKOFF_FIRST_MS * 2 ** over, BACKOFF_MAX_MS) : 0;
    this.state.set(provider, { failures: failures + 1, until });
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
  fits?: (provider: string, workspaceId: string) => Promise<boolean>;
  /** Whether RelayRunner can reach the provider for the workspace: an adapter with its key saved. */
  account?: (env: Env, db: Db, workspaceId: string) => Promise<unknown>;
  now?: () => number;
}

/**
 * Routes the job to a lease provider: the label it runs on once the label's ProviderRunner holds
 * the lease's money, `refused` when it can't, or null when RelayRunner can't reach the provider (no
 * adapter, or no key saved for it). The provider itself is asked when GitHub queues the job.
 */
export async function apiProviderPick(
  env: Env,
  db: Db,
  provider: string,
  {
    routeId = newRouteId(),
    ...job
  }: Omit<LabelJob, "provider" | "label" | "cpus"> & {
    routeId?: string;
  },
  cpus: number,
  deps: ApiPickDeps,
): Promise<string | { refused: ProviderRefusal } | null> {
  const now = deps.now ?? Date.now;
  const account = await (
    deps.account ?? ((env, db, workspaceId) => providerConnection(env, db, provider, workspaceId))
  )(env, db, job.workspaceId).catch(() => null);
  if (!account) return null;
  if (deps.backoff.blocked(provider, now())) return { refused: deps.backoff.skipReason(provider) };
  // The ProviderRunner places the hold for real; this only saves waking it for a lease nobody can
  // pay for. A check that fails leaves the decision to the ProviderRunner.
  if (deps.fits && !(await deps.fits(provider, job.workspaceId).catch(() => true)))
    return { refused: { outcome: "balance_low" } };
  return keepRoute({ ...job, provider, label: sandboxLabel(provider, cpus, routeId), cpus }, deps);
}

/** Has the label's ProviderRunner keep the route: the label, or why it couldn't. */
export async function keepRoute(
  picked: LabelJob,
  deps: Pick<ApiPickDeps, "route">,
): Promise<string | { refused: ProviderRefusal }> {
  // No runner and no provider call yet: those wait for GitHub to queue the job.
  const routed = await deps.route(picked).catch((error: unknown): RouteAnswer => {
    log.warn("provider_api.route", "couldn't keep a route", {
      provider: picked.provider,
      label: picked.label,
      workspaceId: picked.workspaceId,
      repo: picked.repo,
      error: errorMessage(error),
    });
    return {
      ok: false,
      refused: { outcome: "failed", code: "route_failed" },
    };
  });
  return routed.ok ? picked.label : { refused: routed.refused };
}

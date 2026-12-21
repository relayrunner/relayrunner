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
  provider: string;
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

/**
 * A start's answer. `retryAfterSeconds` is set when the provider refused for its own start limit
 * (`rate_limited`), so the Router can skip it until the limit lets starts through again.
 */
export type StartAnswer =
  | { ok: true; priceKey: string }
  | { ok: false; refused: ProviderRefusal; retryAfterSeconds?: number };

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

// A provider that refused for its start limit without saying how long to wait is skipped this long.
const RATE_LIMIT_DEFAULT_S = 60;
// Boat's hour and day windows can ask for a wait of hours. The Router asks again after an hour at
// most, so a limit raised in the meantime (a bigger plan) is noticed.
const RATE_LIMIT_MAX_S = 60 * 60;

/**
 * How long to skip the provider for a refused start: the wait it asked for when it refused for its
 * start limit (`rate_limited`), or null for any other answer.
 */
export function rateLimitWait(result: StartResult & { ok: false }): number | null {
  if (result.refusal?.code !== "rate_limited") return null;
  const asked = result.refusal.retryAfterSeconds ?? RATE_LIMIT_DEFAULT_S;
  return Math.min(Math.max(asked, 1), RATE_LIMIT_MAX_S);
}

// After this many failures in a row (no answer, an error, a refused key), the Router stops asking
// the provider for a while, so an outage doesn't cost every pick the 10-second wait.
const BACKOFF_AFTER = 3;
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/**
 * Failures in a row per provider, and when a provider's start limit lets starts through again, in
 * the Router's memory: lost on restart, which is fine.
 */
export class ProviderBackoff {
  private state = new Map<string, { failures: number; until: number }>();
  private limitedUntil = new Map<string, number>();

  blocked(provider: string, now = Date.now()) {
    return (this.state.get(provider)?.until ?? 0) > now;
  }

  /** Whether the provider refused a start for its start limit, and the wait it asked for isn't up. */
  limited(provider: string, now = Date.now()) {
    return (this.limitedUntil.get(provider) ?? 0) > now;
  }

  /**
   * Counts a start's answer: null when the provider took it. `retryAfterSeconds` (from
   * rateLimitWait) skips the provider that long, since every start before then would be refused.
   */
  record(
    provider: string,
    refused: ProviderRefusal | null,
    now = Date.now(),
    retryAfterSeconds?: number,
  ) {
    if (retryAfterSeconds !== undefined) {
      this.limitedUntil.set(provider, now + retryAfterSeconds * 1000);
      return;
    }
    this.limitedUntil.delete(provider);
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
  job: Omit<LabelJob, "provider" | "label" | "cpus">,
  cpus: number,
  deps: ApiPickDeps,
): Promise<string | { refused: ProviderRefusal } | null> {
  const now = deps.now ?? Date.now;
  const account = await (
    deps.account ?? ((env, db, workspaceId) => providerConnection(env, db, provider, workspaceId))
  )(env, db, job.workspaceId).catch(() => null);
  if (!account) return null;
  if (deps.backoff.blocked(provider, now()))
    return { refused: { outcome: "failed", code: "backing_off" } };
  // Its start limit is full: the next step takes the job now, instead of this one ending it later.
  if (deps.backoff.limited(provider, now()))
    return { refused: { outcome: "full", code: "rate_limited" } };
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

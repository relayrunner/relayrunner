// The balance pool: one step in the runner order for jobs paid from the balance, where RelayRunner
// chooses the provider. Its accounts there have low limits of their own, shared by every workspace,
// so a job isn't tied to one: its label names the pool, and the label's ProviderRunner
// (src/durable-objects/provider-runner.ts) offers it to each provider in turn, cheapest first, while
// it stays queued. ProviderPool (src/durable-objects/provider-pool.ts) counts what runs on each.
//
// Only workspaces with the `balance-pool` flag on use the step.
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import { POOL_KEY, sandboxLabel } from "@relayrunner/providers/sandbox";
import type { Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { providerConnection } from "../providers/compute/adapters.ts";
import { keepRoute, type LabelJob, type RouteAnswer } from "./api-provider-pick.ts";
import { newRouteId, type ProviderRefusal, type WalkOrder } from "./routing.ts";

/**
 * The providers in the pool, and how many machines RelayRunner runs on each at once: its account's
 * own limit there, or less. The mock is there to try the pool before the first real one.
 */
const POOL_LIMITS: Readonly<Record<string, number>> = { mock: 4 };

const POOL_PROVIDERS = Object.keys(POOL_LIMITS);

/** How many machines the pool runs on a provider at once, or null for one that isn't in it. */
export const poolLimit = (provider: string): number | null => POOL_LIMITS[provider] ?? null;

/** The order with its pool steps skipped unless `on` says the workspace has the pool. */
export async function gatePoolSteps(
  order: WalkOrder,
  on: () => Promise<boolean>,
): Promise<WalkOrder> {
  if (!order.steps.some((step) => step.key === POOL_KEY) || (await on())) return order;
  return {
    ...order,
    steps: order.steps.map((step) =>
      step.key === POOL_KEY ? { ...step, methodDisabled: true } : step,
    ),
  };
}

export interface PoolPickDeps {
  /** The label's ProviderRunner: prices the providers, holds the money and keeps the label. */
  route: (job: LabelJob) => Promise<RouteAnswer>;
  /** Whether the workspace has any balance to spend, checked before waking the ProviderRunner. */
  fits: (workspaceId: string) => Promise<boolean>;
  /** The providers to choose from. */
  providers?: readonly string[];
  /** Whether RelayRunner can reach a provider for the workspace: an adapter with its key saved. */
  reachable?: (env: Env, db: Db, provider: string, workspaceId: string) => Promise<unknown>;
}

/**
 * Routes the job to the pool: the label it runs on, `refused` when no provider can take it now or
 * the balance can't cover it, or null when RelayRunner can reach none of the providers. An operator
 * takes one out of the pool by turning its Balance method off (Admin › Providers).
 */
export async function balancePoolPick(
  env: Env,
  db: Db,
  {
    routeId = newRouteId(),
    ...job
  }: Omit<LabelJob, "provider" | "pool" | "label" | "cpus"> & { routeId?: string },
  cpus: number,
  catalog: readonly CatalogProvider[],
  { providers = POOL_PROVIDERS, reachable = providerConnection, ...deps }: PoolPickDeps,
): Promise<string | { refused: ProviderRefusal } | null> {
  const offered = providers.filter(
    (id) => catalog.find((provider) => provider.id === id)?.methods.balance !== false,
  );
  const reached = await Promise.all(
    offered.map((id) => reachable(env, db, id, job.workspaceId).catch(() => null)),
  );
  const pool = offered.filter((_, index) => reached[index]);
  if (pool.length === 0) return null;
  // The ProviderRunner places the hold for real. A check that fails leaves the decision to it.
  if (!(await deps.fits(job.workspaceId).catch(() => true)))
    return { refused: { outcome: "balance_low" } };
  const label = sandboxLabel(POOL_KEY, cpus, routeId);
  return keepRoute({ ...job, provider: POOL_KEY, pool, label, cpus }, deps);
}

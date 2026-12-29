// Whether the workspace's Quiet Robot organization can start a job now, for the Router's Quiet Robot
// step. Quiet Robot leaves a job queued while the organization is at its plan's limit or its
// connection's, or out of credit (https://www.quietrobot.ai/docs/sandboxes/plans-and-limits), so the
// step passes the job on instead.
//
// It's read with the workspace's Quiet Robot connection right before the step takes a job, and reused
// for QUIETROBOT_TTL_MS; the jobs the Router sends there meanwhile are held (RunningRoom). For any
// part Quiet Robot doesn't answer, the step takes the job: a missing number shouldn't stall CI.
//
// Without a card there, a key lasts 7 days at most and one job runs at a time. That limit is kept on
// the connection, so once the key ends the Router still sends one job at a time, by its own count.
import type { Backlog, ProviderHeld, RunningLimit } from "@relayrunner/activity";
import { isProviderLabel } from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { type Db, schema } from "../../db/index.ts";
import { errorMessage } from "../../errors.ts";
import { log } from "../../log.ts";
import type { SeenJob } from "../../routing/running-limits.ts";
import { ProviderAuthError } from "./billing/index.ts";
import {
  quietRobotAccount,
  type QuietRobotJob,
  quietRobotJobs,
  quietRobotPlanJobs,
  type QuietRobotPool,
  quietRobotPools,
} from "./billing/quietrobot.ts";
import { openToken, type TokenKeys } from "./provider-tokens.ts";

// How long a reading is reused. Short, since room frees up as jobs finish.
export const QUIETROBOT_TTL_MS = 10_000;
// How long a job waits at Quiet Robot before the ones after it go elsewhere.
const STUCK_MINUTES = 1;

/** What Quiet Robot says about the account. A part it didn't answer is null. */
export interface QuietRobotReading {
  /** The jobs that can run at once under the plan, or null when it has no hard limit. */
  limit: number | null;
  creditReady: boolean | null;
  pools: QuietRobotPool[] | null;
  /** Null when they can't be read, which leaves the Router its own count for `limit`. */
  jobs: QuietRobotJob[] | null;
}

/**
 * Read the workspace's Quiet Robot account with its connection. When it can't be, only the limit it
 * last had, or null without one. Never throws.
 */
export async function readQuietRobotAccount(
  env: TokenKeys,
  db: Db,
  workspaceId: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<QuietRobotReading | null> {
  const connections = schema.providerConnection;
  const key = and(eq(connections.workspaceId, workspaceId), eq(connections.provider, "quietrobot"));
  const unreadable = (error: unknown) => {
    log.warn("provider.quietrobot_unreadable", "quiet robot account unreadable", {
      workspaceId,
      error,
    });
    return null;
  };
  let remembered: QuietRobotReading | null = null;
  try {
    const [connection] = await db
      .select({ token: connections.token, failure: connections.failure, plan: connections.plan })
      .from(connections)
      .where(key)
      .limit(1);
    if (!connection) return null;
    const last = quietRobotPlanJobs(connection.plan);
    if (last !== null) remembered = { limit: last, creditReady: null, pools: null, jobs: null };
    // A refused key stays refused until someone pastes a new one, which clears the failure.
    if (connection.failure === "token_rejected") return remembered;
    const token = await openToken(env, workspaceId, "quietrobot", connection.token);
    const ctx = { token, options: {}, fetch: fetcher };
    const [account, pools, jobs] = await Promise.all([
      quietRobotAccount(ctx),
      quietRobotPools(ctx).catch(unreadable),
      quietRobotJobs(ctx).catch(unreadable),
    ]);
    if (account.plan !== connection.plan)
      await db.update(connections).set({ plan: account.plan }).where(key).catch(unreadable);
    return { limit: account.limit, creditReady: account.creditReady, pools, jobs };
  } catch (error) {
    // The provider page's Connection tab then says the key stopped working.
    if (error instanceof ProviderAuthError)
      await db
        .update(connections)
        .set({ failure: "token_rejected", error: errorMessage(error).slice(0, 500), failedAt: now })
        .where(key)
        .catch(unreadable);
    unreadable(error);
    return remembered;
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The connections that run the jobs of `repo` ("owner/name"). */
function poolsOf(pools: QuietRobotPool[] | null, repo: string): QuietRobotPool[] {
  const [owner = "", name = ""] = repo.split("/");
  return (pools ?? []).filter(
    (pool) =>
      same(pool.owner, owner) &&
      (pool.repositories === null || pool.repositories.some((each) => same(each, name))),
  );
}

/** Whether Quiet Robot would leave any job of `repo` queued for now, or null when it wouldn't (or can't be told). */
export function quietRobotHeld(
  reading: Pick<QuietRobotReading, "creditReady" | "pools"> | null,
  repo: string,
): ProviderHeld | null {
  if (!reading) return null;
  const pools = poolsOf(reading.pools, repo);
  if (pools.length > 0 && pools.every((pool) => !pool.enabled)) return { reason: "paused" };
  return reading.creditReady === false ? { reason: "no_credit" } : null;
}

// What a waiting job says about the next one: the whole organization is full, its connection is, or
// only the machines of its label are. Other reasons pass by themselves.
const ACCOUNT_FULL = new Set(["plan_limit"]);
const POOL_FULL = new Set(["connection_limit", "budget"]);
const LABEL_FULL = new Set(["large_limit", "capacity", "kvm", "kvm_full", "kvm_limit"]);

/**
 * The jobs that wait for the same room a job of `repo` on `label` needs, or null when none has for
 * long. It covers the limits Quiet Robot only tells by a job that waits: a paid plan's jobs at once,
 * the hours a day without a card, a connection's budget, and machines that are all in use.
 */
export function quietRobotStuck(
  { jobs, pools }: Pick<QuietRobotReading, "jobs" | "pools">,
  repo: string,
  label: string,
  now = Date.now(),
): Backlog | null {
  const mine = poolsOf(pools, repo);
  const stuck = (jobs ?? []).filter(
    (job) =>
      job.waitingFor !== null &&
      now - job.createdAt.getTime() > STUCK_MINUTES * 60_000 &&
      (ACCOUNT_FULL.has(job.waitingFor) ||
        (POOL_FULL.has(job.waitingFor) && poolsOf(mine, job.repo).length > 0) ||
        (LABEL_FULL.has(job.waitingFor) && same(job.label, label))),
  );
  return stuck.length > 0 ? { jobs: stuck.length, minutes: STUCK_MINUTES } : null;
}

/** The jobs Quiet Robot knows about, which settle the holds on the ones the Router sent. */
export const quietRobotSeen = ({ jobs }: Pick<QuietRobotReading, "jobs">): SeenJob[] =>
  (jobs ?? []).flatMap(({ runId, label, createdAt, done }) =>
    runId === null ? [] : [{ runId, label, seenAt: createdAt.getTime(), done }],
  );

/**
 * What stops a job of `repo` from starting under the plan's limit or its connection's, or null when
 * it fits. `held` are the labels of jobs sent since the reading, to any provider.
 */
export function quietRobotFull(
  { limit, pools, jobs }: Pick<QuietRobotReading, "limit" | "pools" | "jobs">,
  held: string[],
  repo: string,
): RunningLimit | null {
  const open = (jobs ?? []).filter((job) => !job.done);
  const sent = held.filter((label) => isProviderLabel("quietrobot", label)).length;
  const over = (used: number, max: number | null): RunningLimit | null =>
    max !== null && used >= max ? { used, needs: 1, limit: max, unit: "jobs", plan: true } : null;
  const mine = poolsOf(pools, repo).filter((pool) => pool.enabled);
  const poolLimit =
    mine.length > 0 && mine.every((pool) => pool.maxRunners !== null)
      ? mine.reduce((sum, pool) => sum + pool.maxRunners!, 0)
      : null;
  return (
    over(open.length + sent, limit) ??
    over(open.filter((job) => poolsOf(mine, job.repo).length > 0).length + sent, poolLimit)
  );
}

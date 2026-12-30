// Whether a Quiet Robot organization can start a job now. Quiet Robot leaves a job queued while the
// organization is at its plan's limit or its connection's, or out of credit
// (https://www.quietrobot.ai/docs/sandboxes/plans-and-limits). Most accounts have no card there: one
// job runs at a time, and a key lasts 7 days at most. So without a working key it's one job at a time.
import type { Backlog } from "@relayrunner/activity";
import type { AccountRoom } from "../../routing/running-limits.ts";
import {
  NO_CARD_JOBS,
  type QuietRobotAccount as QuietRobotPlan,
  quietRobotAccount,
  type QuietRobotJob,
  quietRobotJobs,
  quietRobotPlanJobs,
  type QuietRobotPool,
  quietRobotPools,
} from "../connections/billing/quietrobot.ts";
import type { ProviderLimits } from "./types.ts";

// How long a job waits at Quiet Robot before the ones after it go elsewhere.
const STUCK_MINUTES = 1;

/** What Quiet Robot says about the account. A part it didn't answer is null. */
export interface QuietRobotAccount extends Pick<QuietRobotPlan, "plan" | "limit" | "creditReady"> {
  pools: QuietRobotPool[] | null;
  jobs: QuietRobotJob[] | null;
}

export const quietrobot: ProviderLimits<QuietRobotAccount> = {
  // Short, since room frees up as jobs finish.
  reuseMs: 10_000,

  async readAccount(ctx) {
    const [{ plan, limit, creditReady }, pools, jobs] = await Promise.all([
      quietRobotAccount(ctx),
      ctx.optional(quietRobotPools(ctx)),
      ctx.optional(quietRobotJobs(ctx)),
    ]);
    return { plan, limit, creditReady, pools, jobs };
  },

  limitsFor({ limit, creditReady, pools, jobs }, { repo, label }) {
    const mine = poolsOf(pools, repo);
    if (mine.length > 0 && mine.every((pool) => !pool.enabled))
      return { held: { reason: "paused" } };
    if (creditReady === false) return { held: { reason: "no_credit" } };
    const open = jobs?.filter((job) => !job.done);
    const rooms: AccountRoom[] = [];
    if (limit !== null) rooms.push({ unit: "jobs", limit, used: open?.length });
    const active = mine.filter((pool) => pool.enabled);
    if (open && active.length > 0 && active.every((pool) => pool.maxRunners !== null))
      rooms.push({
        unit: "jobs",
        limit: active.reduce((sum, pool) => sum + pool.maxRunners!, 0),
        used: open.filter((job) => poolsOf(active, job.repo).length > 0).length,
        someRepos: true,
      });
    const backlog = stuckJobs(jobs ?? [], mine, label);
    return {
      busy: backlog && { backlog },
      rooms,
      seen: (jobs ?? []).flatMap(({ runId, label, createdAt, done }) =>
        runId === null ? [] : [{ runId, label, seenAt: createdAt.getTime(), done }],
      ),
    };
  },

  planOf: ({ plan }) => plan,

  withoutAccount(why, lastPlan) {
    // An outage doesn't change what the key last showed.
    if (why === "read_failed" && quietRobotPlanJobs(lastPlan) === null) return {};
    return { rooms: [{ unit: "jobs", limit: NO_CARD_JOBS, assumed: true }] };
  },
};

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

// What a waiting job says about the next one: the whole organization is full, its connection is, or
// only the machines of its label are. Other reasons pass by themselves.
const ACCOUNT_FULL = new Set(["plan_limit"]);
const POOL_FULL = new Set(["connection_limit", "budget"]);
const LABEL_FULL = new Set(["large_limit", "capacity", "kvm", "kvm_full", "kvm_limit"]);

/**
 * The jobs that have waited for the same room a job on `label` through the connections `mine` needs.
 * It covers the limits Quiet Robot only tells by a job that waits: a paid plan's jobs at once, the
 * hours a day without a card, a connection's budget, and machines that are all in use.
 */
function stuckJobs(
  jobs: QuietRobotJob[],
  mine: QuietRobotPool[],
  label: string,
): Backlog | undefined {
  const stuck = jobs.filter(
    (job) =>
      job.waitingFor !== null &&
      Date.now() - job.createdAt.getTime() > STUCK_MINUTES * 60_000 &&
      (ACCOUNT_FULL.has(job.waitingFor) ||
        (POOL_FULL.has(job.waitingFor) && poolsOf(mine, job.repo).length > 0) ||
        (LABEL_FULL.has(job.waitingFor) && same(job.label, label))),
  );
  return stuck.length > 0 ? { jobs: stuck.length, minutes: STUCK_MINUTES } : undefined;
}

// Quiet Robot's REST API with a read-only API key (https://api.quietrobot.ai/api/v1/openapi.json).
// It has each job's cost too, but a sync stores no rows yet: only the Router reads the account.
import {
  type AdapterContext,
  type BillingAdapter,
  date,
  num,
  ProviderApiError,
  requestJson,
  text,
} from "./types.ts";

const BASE = "https://api.quietrobot.ai/api/v1";

// The most Quiet Robot returns at once, newest first. It runs up to 125 at a time.
const JOBS = 200;

/**
 * What a connection's `plan` holds while the account has no card or credit: the Free plan's limits,
 * which Pay as you go has too until a card is added. They're one job at a time, and API keys that
 * last 7 days at most (https://www.quietrobot.ai/docs/sandboxes/plans-and-limits).
 */
const NO_CARD_PLAN = "free";
export const NO_CARD_JOBS = 1;
const NO_CARD_KEY_MS = 7 * 86_400_000;

/**
 * The jobs a connection's account can run at once by the plan last read, or null when that plan isn't
 * capped. One until a plan was read.
 */
export const quietRobotPlanJobs = (plan: string | null) =>
  plan === null || plan === NO_CARD_PLAN ? NO_CARD_JOBS : null;

/**
 * The latest a key saved at `savedAt` can work, or null on a plan whose keys can last. Quiet Robot
 * doesn't say when a key ends, and it may have been made some time before it was saved.
 */
export const quietRobotKeyEnds = (plan: string | null, savedAt: Date) =>
  plan === NO_CARD_PLAN ? new Date(savedAt.getTime() + NO_CARD_KEY_MS) : null;

export interface QuietRobotAccount {
  /** The Quiet Robot organization the key belongs to. */
  name: string | null;
  plan: string | null;
  /** The most jobs that can run at once, when the plan has a hard limit. */
  limit: number | null;
  /** Whether there's a card or credit to start a job with, or null when Quiet Robot doesn't say. */
  creditReady: boolean | null;
}

/** A Quiet Robot connection to GitHub, with its own limit on jobs at once. */
export interface QuietRobotPool {
  owner: string;
  /** The names of the repositories it runs jobs for, or null for all of the owner's. */
  repositories: string[] | null;
  maxRunners: number | null;
  enabled: boolean;
}

export interface QuietRobotJob {
  runId: number | null;
  /** "owner/name" */
  repo: string;
  label: string;
  createdAt: Date;
  done: boolean;
  /** Why it has no runner yet, such as "plan_limit". Null once it does. */
  waitingFor: string | null;
}

export async function quietRobotAccount(ctx: AdapterContext): Promise<QuietRobotAccount> {
  const [usage, setup] = await Promise.all([
    requestJson<{
      organization?: { name?: unknown } | null;
      plan?: { id?: unknown };
      limits?: { concurrent?: unknown } | null;
    }>(ctx, `${BASE}/usage`),
    requestJson<{ credit?: { ready?: unknown; status?: unknown } }>(
      ctx,
      `${BASE}/github-runners/setup`,
    ),
  ]);
  const plan = text(usage.plan?.id);
  if (!plan) throw new ProviderApiError("Quiet Robot's answer had no plan");
  const ready = setup.credit?.ready;
  // Only Free lists its limits, but Pay as you go without a card or credit has the same one, so
  // it's one job unless Quiet Robot says there is a card or credit.
  const status = text(setup.credit?.status);
  const limit =
    num(usage.limits?.concurrent) ?? (status === null || status === "none" ? NO_CARD_JOBS : null);
  return {
    name: text(usage.organization?.name),
    plan: limit === null ? plan : NO_CARD_PLAN,
    limit,
    creditReady: typeof ready === "boolean" ? ready : null,
  };
}

const repoName = (repo: string) => repo.split("/").at(-1)!;

export async function quietRobotPools(ctx: AdapterContext): Promise<QuietRobotPool[]> {
  const body = await requestJson<{
    pools?: {
      owner?: unknown;
      repo?: unknown;
      repositories?: unknown;
      maxRunners?: unknown;
      enabled?: unknown;
    }[];
  }>(ctx, `${BASE}/github-runners`);
  if (!Array.isArray(body.pools)) throw new ProviderApiError("Quiet Robot's answer had no pools");
  return body.pools.flatMap(({ owner, repo, repositories, maxRunners, enabled }) => {
    const login = text(owner);
    if (!login) return [];
    const one = text(repo);
    const some = Array.isArray(repositories)
      ? repositories.flatMap((each) => text(each) ?? [])
      : null;
    return [
      {
        owner: login,
        repositories: one ? [repoName(one)] : (some?.map(repoName) ?? null),
        maxRunners: num(maxRunners),
        enabled: enabled !== false,
      },
    ];
  });
}

// "idle" is a runner that got no job, and has ended.
const DONE = new Set(["done", "failed", "cancelled", "skipped", "idle"]);

/** The organization's latest runner jobs. */
export async function quietRobotJobs(ctx: AdapterContext): Promise<QuietRobotJob[]> {
  const body = await requestJson<{
    jobs?: {
      repo?: unknown;
      labels?: unknown;
      status?: unknown;
      queue?: { reason?: unknown } | null;
      createdAt?: unknown;
      githubUrl?: unknown;
    }[];
  }>(ctx, `${BASE}/github-runners/jobs?limit=${JOBS}`);
  if (!Array.isArray(body.jobs)) throw new ProviderApiError("Quiet Robot's answer had no jobs");
  return body.jobs.flatMap((job) => {
    const repo = text(job.repo);
    const createdAt = date(job.createdAt);
    if (!repo || !createdAt) return [];
    const labels = Array.isArray(job.labels) ? job.labels.flatMap((each) => text(each) ?? []) : [];
    return [
      {
        runId: num(/\/actions\/runs\/(\d+)/.exec(text(job.githubUrl) ?? "")?.[1]),
        repo,
        // Beside it can be "self-hosted" and labels of the account's own.
        label: labels.find((each) => /^quietrobot(-|$)/i.test(each)) ?? labels[0] ?? "",
        createdAt,
        done: DONE.has(String(job.status)),
        waitingFor: job.status === "queued" ? text(job.queue?.reason) : null,
      },
    ];
  });
}

export const quietrobot: BillingAdapter = {
  async verify(ctx) {
    const { name, plan } = await quietRobotAccount(ctx);
    return { accountName: name, plan };
  },

  async usage() {
    return { jobs: [], days: [] };
  },
};

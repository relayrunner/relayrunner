// GET /api/overview, as the dashboard's Overview page reads it: one range of a workspace's CI at a
// glance. Times are epoch ms and durations ms; money is USD, as each job's cost has it
// (apps/api/src/reports/overview.ts).
import type { RunnerPlatform } from "@relayrunner/providers";

/** Every finished job in a range, or in one bucket of it. */
export interface OverviewTotals {
  jobs: number;
  /** Jobs that failed, by a step or by their runner. */
  failed: number;
  /** Job time from start to finish, for jobs that passed. Null with no such job. */
  runP50Ms: number | null;
  runP90Ms: number | null;
  /** From the moment GitHub queued a job until a runner took it. Null with no such job. */
  waitP50Ms: number | null;
  waitP90Ms: number | null;
  /** Billed minutes, each job rounded up as its provider bills it. */
  minutes: number;
  /** What every job cost, after the included minutes that covered some of them (OverviewIncluded). */
  cost: number;
  /** What included minutes covered: the jobs' list price is `cost` plus this. */
  includedCost: number;
  /**
   * What the compared jobs (see OverviewComparison) cost where they ran, and what they would have
   * cost on GitHub-hosted runners, each after included minutes. Null when no job could be compared.
   */
  comparedCost: number | null;
  githubCost: number | null;
  /** What GitHub's included minutes would have covered of `githubCost`. */
  githubIncludedCost: number | null;
}

/** One bar of the range: a day, or a week over long ranges. */
export type OverviewBucket = OverviewTotals & { start: number };

/**
 * The jobs one provider ran: `machine` for connected machines and self-hosted runners, `github` for
 * GitHub-hosted, `other` for a runner no provider owns.
 */
export interface OverviewProvider {
  provider: string;
  jobs: number;
  minutes: number;
  /** After included minutes. */
  cost: number;
  includedCost: number;
}

/**
 * What a provider's plan includes each month (the UTC calendar month) before it bills: minutes, or
 * a dollar credit. Jobs use it in the order they ran, from the start of each month, so the first
 * jobs of a month cost nothing. GitHub's minutes depend on the account's plan and count Linux
 * 2-core minutes (a macOS minute uses about ten), on standard runners only. A runner cloud's come
 * from its plans.json, from a plan every account is on or the one its connection reads.
 */
export interface OverviewIncluded {
  provider: string;
  /** Minutes a month, or a dollar credit a month. */
  minutes: number | null;
  usd: number | null;
  /** The systems it covers, when not every one (Tuist's macOS and Linux minutes are apart). */
  platforms: readonly ("x64" | "arm" | "mac" | "win")[] | null;
  /** What it covered in the range. */
  cost: number;
}

/** Why a job is left out of the GitHub-hosted comparison. */
export type OverviewSkipReason =
  /** It ran on the workspace's own machines. */
  | "machine"
  /** It ran on a GPU runner, which has no GitHub price to compare with. */
  | "gpu"
  /** GitHub has no runner of its system with that many vCPUs. */
  | "size"
  /** Its runner's system or size is unknown, so there's no GitHub runner to match it with. */
  | "unknown";

/**
 * How the range's spend compares with GitHub-hosted runners. Each job is priced at the GitHub-hosted
 * runner of the same system with the fewest vCPUs that still has at least as many as the job's
 * runner, at GitHub's list price on the day it ran (standard runners, then GITHUB_LARGER in
 * @relayrunner/providers). A job that ran on GitHub-hosted runners costs the same on both sides.
 */
export interface OverviewComparison {
  /** Each system with compared jobs, the most GitHub cost first. */
  systems: { system: RunnerPlatform; jobs: number; cost: number; githubCost: number }[];
  /** Jobs left out, by why. */
  skipped: { reason: OverviewSkipReason; jobs: number; cost: number }[];
}

/** A job (a workflow's job, matrix legs together) with the spend behind it, at list price. */
export interface OverviewJob {
  repository: string;
  workflow: string;
  job: string;
  runs: number;
  /** Mean job time over every run, passed or not. */
  avgMs: number;
  cost: number;
}

export interface OverviewReport {
  days: number;
  bucketMs: number;
  totals: OverviewTotals;
  /** The same stretch before the range, or null when the rows it needs are gone. */
  prior: OverviewTotals | null;
  /** Oldest first, one per bucket in the range, empty buckets included. */
  buckets: OverviewBucket[];
  comparison: OverviewComparison;
  /** The most jobs first. */
  providers: OverviewProvider[];
  /** The allowances of providers that ran jobs in the range, the most covered first. */
  included: OverviewIncluded[];
  /** The most spend first, at most 5. */
  jobs: OverviewJob[];
}

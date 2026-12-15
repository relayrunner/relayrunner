// GET /api/overview, as the dashboard's Overview page reads it: one range of a workspace's CI at a
// glance. Times are epoch ms and durations ms; money is estimated USD at list prices.
//
// The API doesn't serve this yet. The dev preview answers it from sample data
// (apps/web/src/lib/sample/overview.ts).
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
  /** What every job cost. */
  cost: number;
  /**
   * What the compared jobs (see OverviewComparison) cost where they ran, and what they would have
   * cost on GitHub-hosted runners. Null when no job could be compared.
   */
  comparedCost: number | null;
  githubCost: number | null;
}

/** One bar of the range: a day, or a week over long ranges. */
export type OverviewBucket = OverviewTotals & { start: number };

/** The jobs one provider ran: `machine` for connected machines, `github` for GitHub-hosted. */
export interface OverviewProvider {
  provider: string;
  jobs: number;
  minutes: number;
  cost: number;
}

/**
 * One job type's median job time in each bucket. The type is the one the AI classifier gave the
 * job (apps/api/src/ai/job-type.ts), or the name someone set for it.
 */
export interface OverviewJobType {
  /** A built-in JobType, or a custom type's name. */
  type: string;
  /** Billed minutes of the type's jobs over the range. */
  minutes: number;
  runP50Ms: number | null;
  /** One per bucket, null for a bucket with no passed job of the type. */
  buckets: (number | null)[];
}

/** Why a job is left out of the GitHub-hosted comparison. */
export type OverviewSkipReason =
  /** It ran on the workspace's own machines. */
  | "machine"
  /** It ran on a GPU runner, which has no GitHub price to compare with. */
  | "gpu"
  /** GitHub has no runner of its system with that many vCPUs. */
  | "size";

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

/** A job (a workflow's job, matrix legs together) with the spend behind it. */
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
  /**
   * Job types, the most minutes first, or null when the workspace has AI job types turned off.
   * Jobs the classifier hasn't read yet are left out.
   */
  jobTypes: OverviewJobType[] | null;
  comparison: OverviewComparison;
  /** The most jobs first. */
  providers: OverviewProvider[];
  /** The most spend first, at most 5. */
  jobs: OverviewJob[];
}

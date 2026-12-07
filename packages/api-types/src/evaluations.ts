// Provider evaluations (GET /api/evaluations, apps/api/src/reports/evaluations.ts), as the dashboard
// reads them. Times are epoch ms.

/** Attempts per evaluation: one cold, four warm. */
export const EVALUATION_RUNS = 5;

/** How long an evaluation stays on its provider's page: after that, Performance says more. */
export const RECENT_DAYS = 30;

export const EVALUATION_STATES = [
  "dispatching",
  "waiting",
  "running",
  "done",
  "failed",
  "cancelled",
] as const;
export type EvaluationState = (typeof EVALUATION_STATES)[number];

export const ACTIVE_STATES: readonly EvaluationState[] = ["dispatching", "waiting", "running"];

/**
 * Where a baseline's runs come from: the default branch, or pull requests for a workflow that runs
 * only on them.
 */
export type BaselineFrom = "default_branch" | "pull_request";

export interface EvaluationWorkflow {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  /** The workflow's file, such as `.github/workflows/ci.yml`. */
  path: string;
  /** Runs in the last BASELINE_DAYS, first attempts only. */
  runs: number;
  /**
   * Passing runs in that time that the baseline is made of: on the default branch, or from pull
   * requests when none ran there (BaselineFrom).
   */
  baselineRuns: number;
  /** The median baseline run, start to finish, or null with none. */
  medianMs: number | null;
  /** Whether its jobs go through a relay, so an evaluation can steer them; null while the run history is still importing. */
  relayed: boolean | null;
  /** Whether it was ever started with workflow_dispatch lately: then it surely can be. */
  dispatched: boolean;
  /** Whether its repo is private: only those can be benchmarked on a machine. */
  private: boolean;
}

/** Where a job's time went, in ms: waiting for a runner, then running. */
export interface Split {
  waitMs: number;
  runMs: number;
}

export interface Attempt {
  attempt: number;
  status: "waiting" | "running" | "done";
  conclusion: string | null;
  /** First job queued to last job finished, once done. */
  ms: number | null;
  /** What the run cost at list prices once done (see runUsd), or null when a job has no price. */
  usd: number | null;
  /**
   * A machine's evaluation only: another job ran on the machine while this run's jobs did, so it
   * shared the machine's CPU and its times may be slower than the machine alone would be.
   */
  busy: boolean;
  jobs: AttemptJob[];
}

export interface JobComparison {
  name: string;
  baseline: Split | null;
  cold: Split | null;
  warm: Split | null;
  /** Medians of what the job cost at list prices: today, run 1, and runs 2 on. */
  usd: { baseline: number | null; cold: number | null; warm: number | null };
  onProvider: boolean;
}

export interface EvaluationReport {
  id: string;
  state: EvaluationState;
  error: string | null;
  provider: string;
  vcpus: number;
  label: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  ref: string;
  runs: number;
  runId: number | null;
  createdAt: number;
  finishedAt: number | null;
  attempts: Attempt[];
  /** On a pushed branch: the commit whose push run is attempt 1. Null for a dispatched one. */
  headSha: string | null;
  /** Medians of the baseline's runs; `usd` counts only runs whose every job has a price. */
  baseline: {
    from: BaselineFrom;
    runs: number;
    medianMs: number | null;
    waitMs: number | null;
    usd: number | null;
  };
  /** The evaluation's medians: run 1, and runs 2 on. */
  cold: { ms: number | null; waitMs: number | null; usd: number | null };
  warm: { ms: number | null; waitMs: number | null; usd: number | null };
  jobs: JobComparison[];
  /** Runs of the workflow on the provider since the evaluation (routedRunsSince). */
  routedRuns: number;
  /** The machine a MACHINE evaluation ran on, or null for a provider's (or a removed machine). */
  machine: { id: string; name: string; cpuCores: number | null } | null;
  /**
   * A MACHINE evaluation's: how many times a month the workflow ran in the BASELINE_DAYS before
   * it, for what running it on the machine would save at that pace. Null for a provider's.
   */
  runsPerMonth: number | null;
}

export interface RecentEvaluation {
  id: string;
  state: EvaluationState;
  provider: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  vcpus: number;
  attempt: number;
  runs: number;
  createdAt: number;
  /** Attempts that finished, and their median time and cost (warm runs, else the cold one). */
  finished: number;
  ms: number | null;
  usd: number | null;
  /** The workflow's recent runs the evaluation compares against. */
  baselineMs: number | null;
  baselineUsd: number | null;
  /** Runs of the workflow on the provider since, evaluations left out: it's been adopted. */
  routedRuns: number;
}

export interface AttemptJob {
  /** The GitHub job's id, for reading why it failed (GET /runs/jobs/:id/failure). */
  id: number;
  name: string;
  status: "queued" | "running" | "done";
  conclusion: string | null;
  /** The step that failed, such as "2. Set up runner", once a failed job finished. */
  failedStep: string | null;
  split: Split | null;
  /** What it cost at its runner's list price once finished (see runUsd), or null without one. */
  usd: number | null;
  /** Whether it ran on the evaluated provider: jobs without a relay keep their own runner. */
  onProvider: boolean;
}

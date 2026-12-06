// GET /api/runs, /api/runs/jobs and a run's jobs (apps/api/src/reports/runs.ts and job-times.ts),
// as the dashboard reads them. Times are epoch ms.
import type { RunAgent } from "./agents.ts";
import type { Environment } from "./job-times.ts";

export type RunStatus = "queued" | "in_progress" | "completed";

/** One attempt of a workflow run. */
export interface Run {
  repositoryId: number;
  repository: string;
  runId: number;
  runAttempt: number;
  workflow: string | null;
  /** The commit or PR title. Null for runs from before workflow_run was stored. */
  title: string | null;
  /** push, pull_request, schedule, ... Null when only job data is known. */
  event: string | null;
  actor: string | null;
  /** The coding agent it came from, `likely` when only its branch name says so. */
  agent: RunAgent | null;
  /** The commit the run is for. Null when only job data is known. */
  sha: string | null;
  branch: string | null;
  /** The repository's default branch when the run was stored, so lists can pin it. */
  defaultBranch: string | null;
  pullRequest: number | null;
  url: string;
  status: RunStatus;
  /** GitHub's run conclusion, or one worked out from the jobs. Null until it completes. */
  conclusion: string | null;
  startedAt: number | null;
  /** When the run last changed: its last job finished, or GitHub last updated it. */
  updatedAt: number;
  /** First job queued (or the run started) to last job finished. Null until it completes. */
  wallMs: number | null;
  /** Its finished jobs' run times added up: the CI time it used. */
  jobMs: number;
  /** Where its jobs ran, as environment keys (RunsReport.environments). */
  environments: string[];
  /** A RelayRunner pick chose its runners. */
  routed: boolean;
  /** The workflow's usual time: the p90 of its successful runs, with 5+ of them. */
  usualMs: number | null;
  /** For a cancelled run, the newer run on the same branch that it was cancelled for. */
  supersededBy: { runId: number; runAttempt: number } | null;
}

export interface RunsReport {
  /** Days the usual times come from: the window, or the 14 days up to its end if longer. */
  days: number;
  /** Environments the runs used, most used first. */
  environments: Environment[];
  runs: Run[];
  /** More runs fell in the window than the API lists. */
  truncated: boolean;
}

/** How long a job usually takes on an environment: the median and p90 of its successful runs. */
export interface TypicalTime {
  medianMs: number;
  p90Ms: number;
  /** Successful runs behind it: 5 at least. */
  samples: number;
}

/** One job of a run, finished, running or still queued. */
export interface RunJob {
  id: number;
  name: string;
  /**
   * Environment key: where it ran, or for a queued job the runner it's waiting for. Null for a job
   * that finished without a runner taking it.
   */
  environment: string | null;
  status: RunStatus;
  conclusion: string | null;
  queuedAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  /** How long the job usually takes where it runs, when it has 5+ successful runs there. */
  typical: TypicalTime | null;
}

/** What a run's detail says about the run itself, for when the run list hasn't loaded it. */
export type RunHeader = Pick<
  Run,
  | "repository"
  | "workflow"
  | "title"
  | "event"
  | "actor"
  | "agent"
  | "sha"
  | "branch"
  | "pullRequest"
  | "url"
  | "status"
  | "conclusion"
>;

/** A finished run of one job. */
export interface JobRun {
  id: number;
  runId: number;
  runAttempt: number;
  environment: string;
  conclusion: string | null;
  queuedAt: number | null;
  startedAt: number;
  completedAt: number;
}

/**
 * The CPU and memory a job used, as the connected machine that ran it sampled them (JobUsage in
 * @relayrunner/machine-protocol, which validates it). CPU is a share (0 to 1) of the job's `cpus`;
 * memory is in MB, out of `memoryMb`.
 */
export interface JobUsage {
  cpuP95: number;
  cpuPeak: number;
  memoryP95Mb: number;
  memoryPeakMb: number;
  cpus: number;
  memoryMb: number;
  samples: number;
}

/** A job in the History page's job list: a run of one job, with what it belongs to. */
export interface HistoryJob
  extends
    JobRun,
    // Its run's, from workflow_run. Null for runs without one.
    Pick<Run, "sha" | "actor" | "agent" | "branch" | "defaultBranch" | "pullRequest" | "title"> {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  name: string;
  /** The CPU and memory it used, when its machine reported them. */
  usage?: JobUsage;
}

export interface JobsReport {
  days: number;
  environments: Environment[];
  /** Newest first. */
  jobs: HistoryJob[];
  truncated: boolean;
}

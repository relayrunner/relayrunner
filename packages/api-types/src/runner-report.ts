// A runner's page and live jobs (apps/api/src/reports/runner-report.ts and runs.ts). Times are
// epoch ms.
import type { Environment, Stat } from "./job-times.ts";
import type { HistoryJob, TypicalTime } from "./runs.ts";

export interface RunnerBucket {
  /** Epoch ms the bar starts at; a day starts at the reader's local midnight. */
  start: number;
  jobs: number;
  /** Jobs that failed or timed out. Cancelled jobs count in neither. */
  failures: number;
  /** Time spent running jobs, summed. */
  busyMs: number;
}

/** A job the runner ran, with what it belongs to, for its row in the panel. */
export type RunnerJob = HistoryJob;

export interface RunnerReport {
  /** The window, in epoch ms. */
  from: number;
  to: number;
  /** How long each of `buckets` spans (see bucketFor). */
  bucketMs: number;
  environment: Environment;
  stat: Stat;
  /** Jobs sent here that no runner picked up (see missedQuery). */
  missed: number;
  /** Every bar in the window, oldest first, with zeros where there were no jobs. */
  buckets: RunnerBucket[];
  /** Newest first, at most RECENT_LIMIT. */
  recent: RunnerJob[];
  /**
   * A connected machine's connections and disconnections in the window, oldest first. Null for any
   * other runner, whose online history RelayRunner doesn't see.
   */
  connections: { at: number; online: boolean }[] | null;
}

/** A job still going: running on a runner, or queued and waiting for one. Times are epoch ms. */
export interface LiveJob {
  id: number;
  repositoryId: number;
  repository: string;
  runId: number;
  runAttempt: number;
  workflow: string | null;
  name: string;
  /** Its runs-on labels. */
  labels: string[];
  /** Environment key: where it runs, or for a queued job the runner it's waiting for. */
  environment: string;
  queuedAt: number | null;
  startedAt: number | null;
  /**
   * How long the job usually takes on its environment, when it has FEW_RUNS+ successful runs there.
   * With startedAt, when it should finish.
   */
  typical: TypicalTime | null;
}

export interface LiveJobs {
  environments: Environment[];
  /** Running now, longest running first. */
  running: LiveJob[];
  /** Waiting for a runner, longest waiting first. */
  queued: LiveJob[];
}

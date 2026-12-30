// Why jobs failed (apps/api/src/reports/job-failures.ts), and the cause in one word from the AI model
// (apps/api/src/ai/failure-cause.ts).
export type FailureCauseKind = "flaky" | "lint" | "test" | "build" | "infra" | "config";

export type FailureCause = {
  kind: FailureCauseKind;
  /** How sure the model is of `kind`, from 0 to 1. */
  confidence: number;
  /** The chance that running the job again, with no change, passes. */
  passesOnRerun: number;
  /** What a re-run will likely do, when the answers are sure enough and agree; else null. */
  rerun: "passes" | "fails" | null;
};

export interface JobFailure {
  id: number;
  name: string;
  conclusion: string;
  // Where it ran: a runner's label, such as ubuntu-latest.
  runner: string | null;
  // True when the runner failed the job before any of its steps started.
  runnerFailed: boolean;
  // "3. Run tests", or null when GitHub sent no failed step.
  failedStep: string | null;
  annotations: string[];
  // The log's last lines up to its last error, or null when GitHub no longer has the log.
  log: string[] | null;
  // What most likely caused it, from the AI model. Null when AI is off
  // for the workspace or couldn't tell.
  cause: FailureCause | null;
  // Set when GitHub gave up on the job because none of its own runners took it. None of its steps
  // ran, so there's no log and nothing in the code to fix.
  noRunner: NoRunner | null;
}

/** A job GitHub cancelled because it couldn't get one of its own runners for it. */
export interface NoRunner {
  /** How long the job waited before GitHub cancelled it. */
  waitedMs: number | null;
  /** GitHub's own notice on the job says it's short of these runners. */
  capacity: boolean;
  /** What the runners are, such as "macOS", or null when the label doesn't say. */
  platform: string | null;
  /**
   * 10 or 20 when more than that percentage of jobs on the same runners across RelayRunner, the
   * workspace's own left out, never got one in the last 24 hours. Null when it's fewer, too few
   * accounts use them to say, or the job finished longer ago than that.
   */
  elsewhereOver: number | null;
}

export interface RunFailures {
  jobs: JobFailure[];
  // Failed jobs left out past MAX_JOBS.
  more: number;
}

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
  // What most likely caused it, from the AI model (src/ai/failure-cause.ts). Null when AI is off
  // for the workspace or couldn't tell.
  cause: FailureCause | null;
}

export interface RunFailures {
  jobs: JobFailure[];
  // Failed jobs left out past MAX_JOBS.
  more: number;
}

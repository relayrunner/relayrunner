// GET /api/signals and /api/signals/runs (apps/api/src/reports/signals.ts), as the dashboard reads
// them. Times are epoch ms; money is estimated USD.

export type SignalArea = "speed" | "cost" | "complexity";

/** Every signal, by the area it answers to. The page's titles and copy live in the web app. */
export const SIGNALS = {
  // Runs that kept going after a newer run of the same workflow started on the same branch.
  "no-concurrency": "cost",
  // A commit that ran a workflow from both push and pull_request: the push run is the extra one.
  "same-commit": "cost",
  // Jobs under a minute on a billed runner, which pay for the rest of the minute.
  "short-jobs": "cost",
  // Jobs that waited over a minute for a runner to take them, by runs-on labels.
  "queue-waits": "speed",
  // A job that ran alongside others in its run and kept the run going after they all finished.
  "slowest-job": "speed",
  // Jobs that failed in one of their steps and then passed when the run was tried again.
  "flaky-jobs": "speed",
  // Jobs whose runner failed them before any of their steps started, by runs-on labels.
  "runner-failures": "speed",
  // Jobs whose package installs, system packages or image pulls ran one after another, though they
  // could run at once with `parallel`.
  "serial-setup": "speed",
  // Jobs that sat in a step waiting for a service to start, which a `background` step started
  // earlier would have had ready.
  "service-waits": "speed",
  // Runs for pull requests that only changed docs, or, where we haven't read a run's files, for
  // commits or pull requests titled as docs changes (docs: in Conventional Commits).
  "docs-changes": "complexity",
  // Runs on a branch other than the default that started FANOUT_JOBS jobs or more.
  "wide-fanout": "complexity",
} as const satisfies Record<string, SignalArea>;

export type SignalId = keyof typeof SIGNALS;

/**
 * How the Signals Breakdown splits counted jobs. The repository view sums the workflow view. The
 * path view holds only pull request runs whose files we read, each under every folder it changed,
 * so its rows overlap.
 */
export const SIGNAL_BREAKDOWNS = ["person", "workflow", "branch", "trigger", "path"] as const;
export type SignalBreakdownBy = (typeof SIGNAL_BREAKDOWNS)[number] | "repository";

/** One signal's row: a repo and its workflow, job or runner. */
export type SignalRowRef = { signal: SignalId; repository: string; subject: string };

export interface SignalRow {
  repository: string;
  /** The workflow, or "workflow › job". */
  subject: string;
  workflowPath: string | null;
  /** On queue-waits rows, the runner's Job times environment key, for its panel. */
  runnerKey: string | null;
  /** On runner rows (queue-waits, runner-failures), the runs-on labels the subject names. */
  labels: string[] | null;
  /**
   * On runner rows for jobs RelayRunner routed to a runner added from GitHub, that runner's name.
   * Those jobs asked for the label RelayRunner added to it (`rr-runner-<hex>`), which isn't the
   * person's, so `labels` leaves it out.
   */
  runnerName: string | null;
  count: number;
  minutes: number;
  cost: number;
}

export interface Signal {
  id: SignalId;
  area: SignalArea;
  count: number;
  minutes: number;
  cost: number;
  /** The rows with the most time first, at most 5. */
  rows: SignalRow[];
}

export interface SignalBreakdownRow {
  /**
   * A login, workflow, branch, trigger (an event name, or "rerun"), folder ("/" for files at the
   * root) or repository.
   */
  name: string;
  /** The workflow's or folder's repository, on workflow and path rows. */
  repository: string | null;
  workflowPath: string | null;
  runs: number;
  minutes: number;
  cost: number;
}

export interface SignalBreakdown {
  /** The most time first, at most 10. */
  rows: SignalBreakdownRow[];
  /** Everything past those rows, and jobs whose run we never saw. */
  other: { runs: number; minutes: number; cost: number } | null;
}

export interface SignalTrend {
  /** Job minutes per UTC day over the range, oldest first. */
  minutes: number[];
  /**
   * As many days of the range before (the same days of last month for this month), or null when no
   * rollup goes back that far.
   */
  previous: number[] | null;
}

export interface SignalsReport {
  days: number;
  /** Every counted job in the range, for the area summaries. */
  totals: { jobs: number; minutes: number; cost: number };
  /** Signals over the threshold, the most time first. */
  signals: Signal[];
  /**
   * Every counted job split by who started it, repo, workflow, branch and trigger, and pull request
   * runs by the folders they changed. Left out when the caller asks for signals only.
   */
  breakdown?: Record<SignalBreakdownBy, SignalBreakdown>;
  /** On a filtered page, the filter's minutes per day against the range before. */
  trend?: SignalTrend | null;
}

/** One run attempt behind a signal row. */
export interface SignalRun {
  repositoryId: number;
  repository: string;
  runId: number;
  runAttempt: number;
  /** The job the signal is about, on job signals, to open in the run. */
  jobId: number | null;
  workflow: string | null;
  title: string | null;
  event: string | null;
  branch: string | null;
  sha: string | null;
  actor: string | null;
  conclusion: string | null;
  startedAt: number | null;
  /** The part of the run the signal counts, as on its row. */
  runMs: number;
  cost: number;
}

export interface SignalRunsReport {
  days: number;
  /** Newest first, at most 50. */
  runs: SignalRun[];
  /** Every run behind the row, listed or not. */
  total: number;
}

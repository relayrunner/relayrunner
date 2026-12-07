import type {
  FailureCause,
  HistoryJob,
  JobsReport,
  Run,
  RunFilters,
  RunHeader,
  RunJob,
  RunsReport,
} from "@relayrunner/api-types";
import { api } from "@/lib/api";
import { pageQuery } from "@/lib/query";
import type { RouteWalk } from "@/lib/route-walk";
import { type Environment, JOB_RANGES } from "@/lib/job-times";
import type { WorkflowRef } from "@/lib/workflow-ref";
import { RAW_RETENTION_DAYS } from "@relayrunner/api-types";
import {
  priorWindow,
  type RangeOptions,
  reportQuery,
  type TimeRange,
  windowQuery,
} from "@/lib/time-range";

// GET /api/runs and /api/runs/jobs, as History reads them.
export type {
  HistoryJob,
  JobUsage,
  JobsReport,
  Run,
  RunHeader,
  RunJob,
  RunsReport,
  RunStatus,
} from "@relayrunner/api-types";

/** A run's jobs, and how its pick walked the runner order when RelayRunner routed it. */
export type RunJobs = {
  run: RunHeader | null;
  environments: Environment[];
  jobs: RunJob[];
  walk: RouteWalk | null;
};

/** One step of a job, from GitHub. Times are epoch ms. */
export type JobStep = {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: number | null;
  completedAt: number | null;
};

/** A run attempt as History's `?run=` names it: `repositoryId-runId-runAttempt`. */
export type RunIds = Pick<Run, "repositoryId" | "runId" | "runAttempt">;
export const runParam = (run: RunIds) => `${run.repositoryId}-${run.runId}-${run.runAttempt}`;
export function parseRunParam(value: unknown): RunIds | undefined {
  const match = typeof value === "string" && /^(\d+)-(\d+)-(\d+)$/.exec(value);
  if (!match) return undefined;
  return { repositoryId: Number(match[1]), runId: Number(match[2]), runAttempt: Number(match[3]) };
}

/** A job's page on GitHub. */
export const jobUrl = (job: Pick<HistoryJob, "repository" | "runId" | "id">) =>
  `https://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`;

/** A pull request's page on GitHub. */
export const pullRequestUrl = (repository: string, number: number) =>
  `https://github.com/${repository}/pull/${number}`;

/** Both History views open on the last week. */
export const HISTORY_DEFAULT_RANGE: TimeRange = "7d";
/** History's ranges: the usual job ranges, or any days as far back as jobs keep their own rows. */
export const HISTORY_RANGES: RangeOptions = { ...JOB_RANGES, customDays: RAW_RETENTION_DAYS };

/** The workspace's runs in a range, or with `only`, just one workflow's. */
export function getRuns(range: TimeRange, only?: WorkflowRef, filters: RunFilters = {}) {
  const extra = only ? { repo: only.repository, workflow: only.workflow } : {};
  return api<RunsReport>(`/runs?${reportQuery(range, { ...filters, ...extra })}`);
}

export function getJobs(range: TimeRange, filters: RunFilters = {}) {
  return api<JobsReport>(`/runs/jobs?${reportQuery(range, { ...filters })}`);
}

// History's reports, a load per range and set of filters.
export const runsQuery = (range: TimeRange, filters: RunFilters = {}) =>
  pageQuery(["runs", range, filters], () => getRuns(range, undefined, filters));
// Each range is its own load, since the newest jobs alone can fill a busy workspace's list.
export const jobsQuery = (range: TimeRange, filters: RunFilters = {}) =>
  pageQuery(["jobs", range, filters], () => getJobs(range, filters));

// The stretch before the range, for the chart's change: null when there's none to compare with.
// Rows older than RAW_RETENTION_DAYS are gone, so a range that reaches back that far has none.
function priorQuery<T>(path: "runs" | "jobs", range: TimeRange, filters: RunFilters) {
  return pageQuery([path, "prior", range, filters], async () => {
    const window = priorWindow(range, RAW_RETENTION_DAYS);
    const url = path === "runs" ? "/runs" : "/runs/jobs";
    return window ? api<T>(`${url}?${windowQuery(window, { ...filters })}`) : null;
  });
}
export const priorRunsQuery = (range: TimeRange, filters: RunFilters = {}) =>
  priorQuery<RunsReport>("runs", range, filters);
export const priorJobsQuery = (range: TimeRange, filters: RunFilters = {}) =>
  priorQuery<JobsReport>("jobs", range, filters);

export function getRunJobs(run: RunIds) {
  return api<RunJobs>(`/runs/${run.repositoryId}/${run.runId}/${run.runAttempt}/jobs`);
}

/** A job's steps, or null when GitHub no longer has the job. */
export function getJobSteps(jobId: number) {
  return api<{ steps: JobStep[] | null }>(`/runs/jobs/${jobId}/steps`).then(({ steps }) => steps);
}

/** Why a job failed: its failed step, GitHub's annotations and the end of its log. */
export type JobFailure = {
  /** "3. Run tests", or null when GitHub sent no failed step. */
  failedStep: string | null;
  /** True when the runner failed the job before any of its steps started. */
  runnerFailed: boolean;
  annotations: string[];
  /** The log's last lines up to its last error, or null when GitHub no longer has the log. */
  log: string[] | null;
  /** What most likely caused it, from the AI model, or null when AI is off or couldn't tell. */
  cause: FailureCause | null;
};

export type { FailureCause };

export function getJobFailure(jobId: number) {
  return api<JobFailure>(`/runs/jobs/${jobId}/failure`);
}

/** What started a run, the way people say it: "PR #12", "push", "manual". */
export function triggerText(run: Pick<Run, "event" | "pullRequest">) {
  if (!run.event) return null;
  if (run.event.startsWith("pull_request"))
    return run.pullRequest ? `PR #${run.pullRequest}` : "pull request";
  if (run.event === "workflow_dispatch") return "manual";
  return run.event.replaceAll("_", " ");
}

/** A failed result: the job or run broke or ran out of time, rather than being cancelled. */
export const isFailure = (conclusion: string | null) =>
  conclusion === "failure" || conclusion === "timed_out";

/** How a finished run or job ended, as History's chart and Result filter group them. */
export type Result = "success" | "failed" | "cancelled";
export const resultOf = (conclusion: string | null): Result =>
  conclusion === "success" ? "success" : isFailure(conclusion) ? "failed" : "cancelled";

/** A wait this long is worth pointing out. */
export const LONG_WAIT_MS = 60_000;
export const isLongWait = (wait: number | null): wait is number =>
  wait !== null && wait >= LONG_WAIT_MS;

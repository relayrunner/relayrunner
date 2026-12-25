// Runs: each workflow run in the workspace's repos, newest first, for the dashboard's History page
// (Workflows), plus each workflow's whole-run times for Performance (Workflows) and a flat list of
// jobs for History (Jobs). A run's title, trigger and status come from workflow_run webhooks (stored
// here); its jobs, wall time and runners come from job_timing (src/ingest/job-timings.ts), so runs from
// before the App sent workflow_run still show, with less detail. A run's detail also lists the jobs
// still going.
//
// Database cost: the run list reads a range of two installation indexes over the window
// (job_timing_installation_idx, workflow_run_installation_idx), never a scan. A busy workspace's are
// read a day at a time and one after another (day-reads.ts), since D1 runs one query at a time and
// picks and webhooks wait behind a long one. Whole-run times read the same runs, with a saved row for
// each finished day of jobs (run-parts.ts). The job list is one range of job_timing_installation_idx,
// newest first and capped. One run's jobs are a range of job_timing_run_idx.
import { copyToHistory } from "../history/copy-queue.ts";
import { purgeBefore } from "../ingest/purge.ts";
import { readJobsByDay, readRunsByDay } from "./day-reads.ts";
import { environmentFor, nameMachines } from "./environments.ts";
import { DURATION_MS, inWorkspace, PICK, RAN_ON_RUNNER, SPANS } from "./job-sql.ts";
import { d1Source, type JobSource, selectRows } from "./job-source.ts";
import type { RouteWalk } from "@relayrunner/activity";
import {
  agentColumn,
  explicitAgents,
  type PerformanceReport,
  type RunFilters,
  type Run,
  type RunHeader,
  type RunJob,
  type RunsReport,
  type RunStatus,
  type TypicalTime,
  runAgent,
} from "@relayrunner/api-types";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { findInstallation } from "../github/installations.ts";
import {
  type Environment,
  FEW_RUNS,
  jobTimesReport,
  quantile,
  statOf,
  typicalJobTimes,
  typicalKey,
} from "./job-times.ts";
import { DAY_MS, RAW_RETENTION_DAYS } from "../time.ts";
import { hasTrend, lastDays, type ReportWindow, type Window, windowDays } from "./report-window.ts";
import { parseDate } from "../ingest/jobs.ts";
import { archiveOldRuns, type ArchiveStreams } from "../ingest/archive.ts";
import { jobKey, picksForJobs } from "../routing/route-decisions.ts";
import { workflowCosts } from "./workflow-compare.ts";
import { covered, parseSpans, readRunParts, type RunPart } from "./run-parts.ts";
import { rowMatches } from "./run-filters.ts";
import { cached, SETTLED_MS, settledWindow } from "../report-cache.ts";
import type { LiveJob, LiveJobs } from "@relayrunner/api-types";

type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const table = schema.workflowRun;
const timing = schema.jobTiming;

/** The Runs list's default window. A workflow's usual time is the p90 of its successful runs in it. */
const USUAL_DAYS = 14;
/** Most runs one list returns. */
const RUN_LIMIT = 200;

/**
 * Stores one workflow_run delivery. Deliveries are unordered, so a row only takes one GitHub
 * updated later; a redelivery is a no-op. Skipped when the installation has no row yet.
 */
export async function recordWorkflowRun(db: Db, message: WorkflowRunMessage): Promise<boolean> {
  const { installationId, run } = message;
  if (!installationId || !(await findInstallation(db, installationId))) return false;
  const values = workflowRunValues(message);
  // What an attempt never changes stays out of the update: those columns are indexed, and D1 bills
  // a write to each index an update names.
  const {
    installationId: _installation,
    repositoryId: _repository,
    headBranch: _branch,
    headSha: _sha,
    runStartedAt: _started,
    ...changing
  } = values;
  await db
    .insert(table)
    .values({ id: run.id, runAttempt: run.runAttempt, ...values })
    .onConflictDoUpdate({
      target: [table.id, table.runAttempt],
      set: { ...changing, updatedAt: new Date() },
      setWhere: sql`excluded.github_updated_at >= ${table.githubUpdatedAt}`,
    });
  copyToHistory({ workflowRun: [[run.id, run.runAttempt]] });
  return true;
}

/** A workflow_run delivery's row, but its id and attempt. Also how imported runs are written. */
export function workflowRunValues(message: WorkflowRunMessage) {
  const { installationId, run, repository } = message;
  return {
    installationId: installationId!,
    repositoryId: repository.id,
    repositoryFullName: repository.fullName,
    workflowName: run.workflowName,
    workflowId: run.workflowId,
    workflowPath: run.workflowPath,
    defaultBranch: run.defaultBranch,
    displayTitle: run.displayTitle,
    event: run.event,
    actorLogin: run.actorLogin,
    startedById: run.startedBy?.id ?? null,
    startedByLogin: run.startedBy?.login ?? null,
    triggeredById: run.triggeredBy?.id ?? null,
    triggeredByLogin: run.triggeredBy?.login ?? null,
    headBranch: run.headBranch,
    headSha: run.headSha,
    pullRequestNumber: run.pullRequestNumber,
    agent: agentColumn(
      explicitAgents(
        [run.startedBy?.login, run.triggeredBy?.login, run.actorLogin],
        run.headCommitMessage,
      ),
    ),
    status: run.status,
    conclusion: run.conclusion,
    htmlUrl: run.htmlUrl,
    runStartedAt: parseDate(run.runStartedAt),
    githubUpdatedAt: parseDate(run.updatedAt) ?? new Date(message.receivedAt),
  };
}

/**
 * Deletes runs last updated before job_timing keeps its jobs' own rows (RAW_RETENTION_DAYS), the
 * furthest back the Runs page could show their jobs, archiving them first when the archive is
 * bound (src/ingest/archive.ts). Returns how many rows went.
 */
export function purgeOldWorkflowRuns(
  db: Db,
  now = Date.now(),
  archive: ArchiveStreams = {},
): Promise<number> {
  const cutoff = new Date(now - RAW_RETENTION_DAYS * DAY_MS);
  return archive.runs
    ? archiveOldRuns(db, archive.runs, cutoff)
    : purgeBefore(db, table, table.githubUpdatedAt, cutoff);
}

interface JobGroup {
  repository_id: number;
  repository: string;
  run_id: number;
  run_attempt: number;
  workflow_name: string | null;
  jobs: number;
  /** Its jobs' run times added up: the CI time it used. Null with none on a runner. */
  job_ms: number | null;
  failed: number;
  timed_out: number;
  cancelled: number;
  routed: number;
  first_queued: number | null;
  last_completed: number | null;
  /** Each environment that ran a job, `labels␟group␟machine␞`, joined by commas. */
  envs: string | null;
  /** When its jobs ran (SPANS). */
  spans: string | null;
}

/** The finished jobs of each run in the window, grouped by run: a range of the installation index. */
function jobGroupsQuery(workspaceId: string, { from, to }: Window) {
  return sql`
    select ${timing.repositoryId} as repository_id, min(${timing.repositoryFullName}) as repository,
      ${timing.runId} as run_id, ${timing.runAttempt} as run_attempt,
      min(${timing.workflowName}) as workflow_name,
      sum(not ${PICK}) as jobs,
      sum(case when not ${PICK} and ${timing.startedAt} is not null then ${DURATION_MS} end) as job_ms,
      sum(${timing.conclusion} = 'failure') as failed,
      sum(${timing.conclusion} = 'timed_out') as timed_out,
      sum(${timing.conclusion} = 'cancelled') as cancelled,
      max(${PICK}) as routed,
      min(coalesce(${timing.queuedAt}, ${timing.startedAt})) as first_queued,
      max(${timing.completedAt}) as last_completed,
      group_concat(distinct case when not ${PICK} and ${RAN_ON_RUNNER} then ${timing.labels}
        || char(31) || coalesce(${timing.runnerGroupName}, '')
        || char(31) || coalesce(${timing.machineId}, '') || char(30) end) as envs,
      ${SPANS} as spans
    from ${timing}
    where ${inWorkspace(workspaceId)} and ${timing.completedAt} >= ${from}
      and ${timing.completedAt} < ${to}
    group by ${timing.repositoryId}, ${timing.runId}, ${timing.runAttempt}`;
}

const least = <T extends number | string>(a: T | null, b: T | null) =>
  a === null || b === null ? (a ?? b) : a < b ? a : b;
const joined = (...lists: (string | null)[]) => lists.filter(Boolean).join(",");

/** A run's group from two parts of its jobs, as jobGroupsQuery would answer for all of them. */
const mergeGroups = (a: JobGroup, b: JobGroup): JobGroup => ({
  repository_id: a.repository_id,
  repository: least(a.repository, b.repository)!,
  run_id: a.run_id,
  run_attempt: a.run_attempt,
  workflow_name: least(a.workflow_name, b.workflow_name),
  jobs: Number(a.jobs) + Number(b.jobs),
  job_ms: Number(a.job_ms) + Number(b.job_ms),
  failed: Number(a.failed) + Number(b.failed),
  timed_out: Number(a.timed_out) + Number(b.timed_out),
  cancelled: Number(a.cancelled) + Number(b.cancelled),
  routed: Math.max(a.routed, b.routed),
  first_queued: least(a.first_queued, b.first_queued),
  last_completed: Math.max(a.last_completed ?? 0, b.last_completed ?? 0),
  envs: joined(a.envs, b.envs),
  spans: joined(a.spans, b.spans),
});

/** `labels␟group␟machine␞,...` → each environment's raw `labels␟group␟machine`. */
export function splitEnvs(text: string | null): string[] {
  if (!text) return [];
  return text
    .split("\u001e")
    .map((part) => part.replace(/^,/, ""))
    .filter(Boolean);
}

/**
 * How much of a run's wall time no job was running: before the first job started and between jobs,
 * mostly waiting for a runner. Jobs running at the same time count once. `spans` is
 * JobGroup.spans.
 */
export function waitingMs(start: number, end: number, spans: string | null): number {
  let running = 0;
  for (const [from, to] of covered(parseSpans(spans)))
    running += Math.max(0, Math.min(end, to) - Math.max(start, from));
  return Math.max(0, end - start - running);
}

type JobConclusions = Pick<JobGroup, "failed" | "timed_out" | "cancelled">;

function conclusionOfJobs(group: JobConclusions) {
  if (Number(group.failed)) return "failure";
  if (Number(group.timed_out)) return "timed_out";
  if (Number(group.cancelled)) return "cancelled";
  return "success";
}

/**
 * A finished run's result: GitHub's, or one worked out from its jobs. GitHub ends a run whose job
 * hit its `timeout-minutes` as cancelled, so a job that timed out makes the run timed out too.
 */
function runConclusion(github: string | null | undefined, jobs: JobConclusions | undefined) {
  if (github === "cancelled" && Number(jobs?.timed_out)) return "timed_out";
  return github ?? (jobs ? conclusionOfJobs(jobs) : null);
}

// A run's status from its workflow_run row and whether any of its jobs has started. The ingress
// drops GitHub's `in_progress` for runs (their jobs say the same, more often), so a run that isn't
// completed is in progress once a job started. Rows stored before that can still say in_progress.
function runStatus(status: string | undefined, jobStarted: boolean): RunStatus {
  if (status === undefined || status === "completed") return "completed";
  return status === "in_progress" || jobStarted ? "in_progress" : "queued";
}

const runKey = (repositoryId: number, runId: number, runAttempt: number) =>
  `${repositoryId}:${runId}:${runAttempt}`;

type WorkflowRunRow = typeof table.$inferSelect;

// What run lists read of every workflow_run row in the window: enough for status, order, usual
// times and the filters. The rest of a row (title, links, commit) is read for the runs shown only.
const summaryColumns = {
  id: table.id,
  runAttempt: table.runAttempt,
  repositoryId: table.repositoryId,
  repositoryFullName: table.repositoryFullName,
  workflowName: table.workflowName,
  status: table.status,
  conclusion: table.conclusion,
  runStartedAt: table.runStartedAt,
  githubUpdatedAt: table.githubUpdatedAt,
  headBranch: table.headBranch,
  event: table.event,
  actorLogin: table.actorLogin,
  startedByLogin: table.startedByLogin,
  agent: table.agent,
};

const detailColumns = {
  id: table.id,
  runAttempt: table.runAttempt,
  repositoryId: table.repositoryId,
  displayTitle: table.displayTitle,
  headSha: table.headSha,
  defaultBranch: table.defaultBranch,
  pullRequestNumber: table.pullRequestNumber,
  htmlUrl: table.htmlUrl,
};

type DetailRow = Pick<
  WorkflowRunRow,
  | "displayTitle"
  | "event"
  | "actorLogin"
  | "agent"
  | "headBranch"
  | "defaultBranch"
  | "headSha"
  | "pullRequestNumber"
  | "htmlUrl"
>;

/** A run's fields that come from its workflow_run row, when there is one. */
function runFields(
  row: Partial<DetailRow> | undefined,
  run: { repository: string; runId: number; runAttempt: number },
) {
  return {
    repository: run.repository,
    title: row?.displayTitle ?? null,
    event: row?.event ?? null,
    actor: row?.actorLogin ?? null,
    agent: row ? runAgent(row.agent, row.headBranch) : null,
    sha: row?.headSha ?? null,
    branch: row?.headBranch ?? null,
    defaultBranch: row?.defaultBranch ?? null,
    pullRequest: row?.pullRequestNumber ?? null,
    url:
      row?.htmlUrl ??
      `https://github.com/${run.repository}/actions/runs/${run.runId}/attempts/${run.runAttempt}`,
  };
}

/** `repositoryId␟workflow name`: a workflow, as the run list and job times both key it. */
export const workflowKey = (repositoryId: number, workflow: string | null) =>
  `${repositoryId}\u001f${workflow ?? ""}`;

/** The source's workflow_run rows last updated in the window. */
async function readRuns(source: JobSource, window: Window): Promise<SummaryRow[]> {
  const rows = await readRunsByDay(source, window, (part) =>
    selectRows(
      source,
      summaryColumns,
      sql`from ${table} where ${inWorkspace(source.owner, table.installationId)}
        and ${table.githubUpdatedAt} >= ${part.from} and ${table.githubUpdatedAt} < ${part.to}`,
    ),
  );
  return rows.flat();
}

/** Every run that changed in the window: its status, result and wall time, newest first. */
async function runSummaries(db: Db, workspaceId: string, window: Window) {
  // Runs first: one updated after the window ends leaves it, so the sooner they're read the fewer do.
  const source = d1Source(db, workspaceId);
  const rows = await readRuns(source, window);
  // Runs with a job running now. Finished jobs are in `groups`.
  const going = await db
    .selectDistinct({
      repositoryId: timing.repositoryId,
      runId: timing.runId,
      runAttempt: timing.runAttempt,
    })
    .from(timing)
    .where(
      and(
        isNull(timing.completedAt),
        isNotNull(timing.startedAt),
        inWorkspace(workspaceId),
        sql`not ${PICK}`,
      ),
    );
  const groups = await readJobsByDay(source, window, (part) =>
    db.all<JobGroup>(jobGroupsQuery(workspaceId, part)),
  );
  const running = new Set(going.map((run) => runKey(run.repositoryId, run.runId, run.runAttempt)));
  return summarize(rows, groups.flat(), { running });
}

/**
 * Runs from their workflow_run rows and finished jobs, newest first: those `filters` match. `running`
 * is the ones with a job running now, by runKey, which only an unfinished run's status needs.
 */
function summarize(
  rows: SummaryRow[],
  groups: JobGroup[],
  { running, filters = {} }: { running?: Set<string>; filters?: RunFilters } = {},
) {
  // First the cheap parts of every run: enough for the usual times and the order.
  const sources = new Map<string, { group?: JobGroup; row?: SummaryRow }>();
  for (const group of groups) {
    const key = runKey(group.repository_id, group.run_id, group.run_attempt);
    // A run whose jobs finished in two parts of the window, or a part per runner, has several.
    const other = sources.get(key)?.group;
    sources.set(key, { group: other ? mergeGroups(other, group) : group });
  }
  for (const row of rows) {
    const key = runKey(row.repositoryId, row.id, row.runAttempt);
    sources.set(key, { ...sources.get(key), row });
  }
  const summaries = [];
  for (const [key, { group, row }] of sources) {
    // A run seen only as a pick (its jobs still running, no workflow_run yet) has nothing to show.
    if (!row && !Number(group?.jobs)) continue;
    if (!rowMatches(filters, row, row?.workflowName ?? group?.workflow_name ?? null)) continue;
    const status = runStatus(row?.status, Number(group?.jobs) > 0 || !!running?.has(key));
    const startedAt = row?.runStartedAt?.getTime() ?? group?.first_queued ?? null;
    const completedAt =
      status === "completed"
        ? (group?.last_completed ?? row?.githubUpdatedAt.getTime() ?? null)
        : null;
    const summary = {
      group,
      row,
      status,
      startedAt,
      conclusion: status !== "completed" ? null : runConclusion(row?.conclusion, group),
      completedAt,
      wallMs:
        startedAt !== null && completedAt !== null ? Math.max(0, completedAt - startedAt) : null,
      waitMs:
        startedAt !== null && completedAt !== null && group
          ? waitingMs(startedAt, completedAt, group.spans)
          : null,
      updatedAt: Math.max(group?.last_completed ?? 0, row?.githubUpdatedAt.getTime() ?? 0),
      jobMs: Number(group?.job_ms ?? 0),
      workflow: workflowKey(
        row?.repositoryId ?? group?.repository_id ?? 0,
        row?.workflowName ?? group?.workflow_name ?? null,
      ),
    };
    summaries.push(summary);
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

type RunSummary = ReturnType<typeof summarize>[number];
type SummaryRow = { [K in keyof typeof summaryColumns]: WorkflowRunRow[K] };

/** The rest of each run's workflow_run row (detailColumns), by runKey. */
async function runDetails(db: Db, workspaceId: string, rows: SummaryRow[]) {
  if (rows.length === 0) return new Map<string, DetailOf>();
  // One bound value for every run: D1 takes at most 100.
  const keys = JSON.stringify(rows.map((row) => [row.id, row.runAttempt]));
  const details = await db
    .select(detailColumns)
    .from(table)
    .where(
      sql`(${table.id}, ${table.runAttempt}) in (select value ->> 0, value ->> 1 from json_each(${keys}))
        and ${inWorkspace(workspaceId, table.installationId)}`,
    );
  return new Map(
    details.map((detail) => [runKey(detail.repositoryId, detail.id, detail.runAttempt), detail]),
  );
}
type DetailOf = { [K in keyof typeof detailColumns]: WorkflowRunRow[K] };

// How long after a run ended a newer run's start still counts as what cancelled it, for clock skew
// between GitHub's run and job times.
const SUPERSEDE_SLACK_MS = 60_000;

/**
 * For each of `targets` that was cancelled, the newer run of the same workflow on the same branch
 * that started before it ended: the run a concurrency group with cancel-in-progress cancelled it
 * for. Someone cancelling a run just after pushing again reads the same, which is close enough.
 */
export function supersedingRuns(summaries: RunSummary[], targets: RunSummary[]) {
  const started = (summary: RunSummary) => summary.row?.runStartedAt?.getTime() ?? null;
  const branchKey = (summary: RunSummary) =>
    summary.row?.headBranch && started(summary) !== null
      ? `${summary.workflow}\u001f${summary.row.headBranch}`
      : null;
  const byBranch = Map.groupBy(summaries, branchKey);
  const found = new Map<RunSummary, { runId: number; runAttempt: number }>();
  for (const summary of targets) {
    const key = branchKey(summary);
    const start = started(summary);
    if (summary.conclusion !== "cancelled" || key === null || start === null) continue;
    if (summary.completedAt === null) continue;
    const ended = summary.completedAt + SUPERSEDE_SLACK_MS;
    let newer: RunSummary | undefined;
    for (const other of byBranch.get(key) ?? []) {
      const at = started(other)!;
      if (other.row!.id === summary.row!.id || at <= start || at > ended) continue;
      if (!newer || at < started(newer)!) newer = other;
    }
    if (newer) found.set(summary, { runId: newer.row!.id, runAttempt: newer.row!.runAttempt });
  }
  return found;
}

/** Each workflow's successful run times, by workflowKey, newest first. */
function successfulWalls(summaries: RunSummary[]) {
  const walls = new Map<string, RunSummary[]>();
  for (const summary of summaries) {
    if (summary.conclusion !== "success" || summary.wallMs === null) continue;
    const runs = walls.get(summary.workflow);
    if (runs) runs.push(summary);
    else walls.set(summary.workflow, [summary]);
  }
  return walls;
}

/** Each workflow's usual time: the p90 of its successful runs, with at least FEW_RUNS of them. */
function usualTimes(summaries: RunSummary[]) {
  const usual = new Map<string, number | null>();
  for (const [workflow, runs] of successfulWalls(summaries))
    if (runs.length >= FEW_RUNS)
      usual.set(
        workflow,
        quantile(
          runs.map((run) => run.wallMs!).sort((a, b) => a - b),
          0.9,
        ),
      );
  return usual;
}

/** How long usual times read over a window are kept (src/report-cache.ts). */
const USUAL_KEPT_MS = 10 * 60_000;

/** Usual times' cache key: windows on the same 10-minute marks share them. */
function usualKey(workspaceId: string, read: Window) {
  const { from, to } = settledWindow(read);
  return JSON.stringify(["usual-times", workspaceId, from, to]);
}

/**
 * The workspace's runs that changed in the window, newest first, at most RUN_LIMIT. With `only`,
 * just that workflow's runs, so a quiet one isn't crowded out of the limit by busier ones.
 */
export async function listRuns(
  db: Db,
  workspaceId: string,
  window: Window = lastDays(USUAL_DAYS),
  only?: { repository: string; workflow: string },
  filters: RunFilters = {},
): Promise<RunsReport> {
  // Usual times come from at least USUAL_DAYS, so a short window still has enough runs. They barely
  // move from one minute to the next, so they're kept a while, and a load that finds them reads
  // only its own window. One that doesn't reads the longer range once, for both.
  const read = { from: Math.min(window.from, window.to - USUAL_DAYS * DAY_MS), to: window.to };
  let all: RunSummary[] | undefined;
  const usual = new Map(
    await cached(usualKey(workspaceId, read), USUAL_KEPT_MS, async () => {
      all = await runSummaries(db, workspaceId, read);
      return [...usualTimes(all)];
    }),
  );
  all ??= await runSummaries(db, workspaceId, window);
  const summaries = all.filter(
    ({ updatedAt, row, group }) =>
      updatedAt >= window.from &&
      rowMatches(filters, row, row?.workflowName ?? group?.workflow_name ?? null) &&
      (!only ||
        ((row?.repositoryFullName ?? group?.repository) === only.repository &&
          (row?.workflowName ?? group?.workflow_name) === only.workflow)),
  );
  // Then the whole run, for the newest RUN_LIMIT only.
  const shown = summaries.slice(0, RUN_LIMIT);
  const superseded = supersedingRuns(summaries, shown);
  const envs = new Map<string, Environment>();
  const envUse = new Map<string, number>();
  const parsed = new Map<string, Environment>();
  const envKeys = shown.map(({ group }) => {
    const keys = new Set<string>();
    for (const raw of splitEnvs(group?.envs ?? null)) {
      let env = parsed.get(raw);
      if (!env) {
        const [labels, runnerGroup, machine] = raw.split("\u001f");
        env = environmentFor(JSON.parse(labels) as string[], runnerGroup || null, machine || null);
        parsed.set(raw, env);
      }
      envs.set(env.key, env);
      keys.add(env.key);
    }
    for (const key of keys) envUse.set(key, (envUse.get(key) ?? 0) + 1);
    return keys;
  });
  const [details] = await Promise.all([
    runDetails(
      db,
      workspaceId,
      shown.flatMap(({ row }) => (row ? [row] : [])),
    ),
    nameMachines(db, workspaceId, envs),
  ]);
  const runs = shown.map((summary, i): Run => {
    const { group, row } = summary;
    const keys = envKeys[i]!;
    const repository = row?.repositoryFullName ?? group?.repository ?? "";
    const runId = row?.id ?? group?.run_id ?? 0;
    const runAttempt = row?.runAttempt ?? group?.run_attempt ?? 1;
    return {
      ...runFields(
        row && { ...row, ...details.get(runKey(row.repositoryId, row.id, row.runAttempt)) },
        {
          repository,
          runId,
          runAttempt,
        },
      ),
      repositoryId: row?.repositoryId ?? group?.repository_id ?? 0,
      runId,
      runAttempt,
      workflow: row?.workflowName ?? group?.workflow_name ?? null,
      status: summary.status,
      conclusion: summary.conclusion,
      startedAt: summary.startedAt,
      updatedAt: summary.updatedAt,
      wallMs: summary.wallMs,
      jobMs: summary.jobMs,
      environments: [...keys],
      routed: Boolean(Number(group?.routed ?? 0)),
      usualMs: usual.get(summary.workflow) ?? null,
      supersededBy: superseded.get(summary) ?? null,
    };
  });
  return {
    days: windowDays(read),
    environments: [...envs.values()].sort(
      (a, b) => (envUse.get(b.key) ?? 0) - (envUse.get(a.key) ?? 0),
    ),
    runs,
    truncated: summaries.length > RUN_LIMIT,
  };
}

/**
 * One run attempt's jobs from job_timing, picks left out: finished ones and ones still queued or
 * running. Oldest queued first. Jobs that wait on others (`needs:`) only show once GitHub queues
 * them, since GitHub doesn't create them before. `run` is null when nothing of the run is known.
 * `walk` is how the run's pick walked the runner order, for a run RelayRunner routed.
 */
export async function runJobs(
  db: Db,
  workspaceId: string,
  run: { repositoryId: number; runId: number; runAttempt: number },
): Promise<{
  run: RunHeader | null;
  environments: Environment[];
  jobs: RunJob[];
  walk: RouteWalk | null;
}> {
  const [rows, [row], picks] = await Promise.all([
    db
      .select()
      .from(timing)
      .where(
        and(
          eq(timing.runId, run.runId),
          eq(timing.runAttempt, run.runAttempt),
          eq(timing.repositoryId, run.repositoryId),
          inWorkspace(workspaceId),
          sql`not ${PICK}`,
        ),
      ),
    db
      .select()
      .from(table)
      .where(
        and(
          eq(table.id, run.runId),
          eq(table.runAttempt, run.runAttempt),
          eq(table.repositoryId, run.repositoryId),
          inWorkspace(workspaceId, table.installationId),
        ),
      )
      .limit(1),
    picksForJobs(db, [run]),
  ]);
  const first = rows[0];
  const repository = row?.repositoryFullName ?? first?.repositoryFullName;
  let header: RunHeader | null = null;
  if (repository) {
    // Without a workflow_run row, the run is going while any of its jobs is.
    const status = row
      ? runStatus(
          row.status,
          rows.some((each) => each.startedAt),
        )
      : rows.some((each) => !each.completedAt)
        ? "in_progress"
        : "completed";
    const count = (conclusion: string) =>
      rows.filter((each) => each.conclusion === conclusion).length;
    header = {
      ...runFields(row, { repository, ...run }),
      workflow: row?.workflowName ?? first?.workflowName ?? null,
      status,
      conclusion:
        status !== "completed"
          ? null
          : runConclusion(row?.conclusion, {
              failed: count("failure"),
              timed_out: count("timed_out"),
              cancelled: count("cancelled"),
            }),
    };
  }

  const envs = new Map<string, Environment>();
  const envOf = (row: (typeof rows)[number]) => {
    const env = environmentFor(row.labels, row.runnerGroupName, row.machineId);
    envs.set(env.key, env);
    return env.key;
  };
  const jobs = rows.map((row): RunJob => {
    const status = row.completedAt ? "completed" : row.startedAt ? "in_progress" : "queued";
    return {
      id: row.id,
      name: row.name,
      environment: status === "completed" && !row.startedAt ? null : envOf(row),
      status,
      conclusion: row.conclusion,
      queuedAt: row.queuedAt?.getTime() ?? null,
      startedAt: row.startedAt?.getTime() ?? null,
      completedAt: row.completedAt?.getTime() ?? null,
      typical: null,
    };
  });
  const keyOf = (job: RunJob, environment: string) => ({
    repositoryId: run.repositoryId,
    workflow: header?.workflow ?? null,
    name: job.name,
    environment,
  });
  const [typical] = await Promise.all([
    header
      ? typicalJobTimes(
          db,
          workspaceId,
          jobs.flatMap((job) => (job.environment ? [keyOf(job, job.environment)] : [])),
        )
      : Promise.resolve(new Map<string, TypicalTime>()),
    nameMachines(db, workspaceId, envs),
  ]);
  for (const job of jobs)
    if (job.environment) job.typical = typical.get(typicalKey(keyOf(job, job.environment))) ?? null;
  return {
    run: header,
    // Only once the run is known to be the workspace's: decisions aren't scoped to one.
    walk: header ? (picks.get(jobKey(run))?.walk ?? null) : null,
    environments: [...envs.values()],
    jobs: jobs.sort(
      (a, b) => (a.queuedAt ?? Infinity) - (b.queuedAt ?? Infinity) || a.name.localeCompare(b.name),
    ),
  };
}

/** Jobs left unfinished longer than this are left out: GitHub never said they ended. */
const LIVE_MS = DAY_MS;
/** Most jobs the live list returns. */
const LIVE_LIMIT = 200;

/**
 * The workspace's jobs still going, picks left out, for the Runners page. One range of
 * job_timing_installation_idx: the workspace's installations with completed_at null.
 */
export async function liveJobs(db: Db, workspaceId: string, now = Date.now()): Promise<LiveJobs> {
  const since = sql`coalesce(${timing.startedAt}, ${timing.queuedAt}, ${timing.createdAt})`;
  const rows = await db
    .select({
      id: timing.id,
      repositoryId: timing.repositoryId,
      repository: timing.repositoryFullName,
      runId: timing.runId,
      runAttempt: timing.runAttempt,
      workflow: timing.workflowName,
      name: timing.name,
      labels: timing.labels,
      runnerGroupName: timing.runnerGroupName,
      machineId: timing.machineId,
      queuedAt: timing.queuedAt,
      startedAt: timing.startedAt,
    })
    .from(timing)
    .where(
      and(
        inWorkspace(workspaceId),
        sql`${timing.completedAt} is null and not ${PICK} and ${since} >= ${now - LIVE_MS}`,
      ),
    )
    // Running jobs by when they started, queued ones by when they were queued: oldest first.
    .orderBy(since)
    .limit(LIVE_LIMIT);
  const envs = new Map<string, Environment>();
  const running: LiveJob[] = [];
  const queued: LiveJob[] = [];
  for (const { runnerGroupName, machineId, ...row } of rows) {
    const env = environmentFor(row.labels, runnerGroupName, machineId);
    envs.set(env.key, env);
    const job: LiveJob = {
      ...row,
      environment: env.key,
      queuedAt: row.queuedAt?.getTime() ?? null,
      startedAt: row.startedAt?.getTime() ?? null,
      typical: null,
    };
    (job.startedAt === null ? queued : running).push(job);
  }
  const all = [...running, ...queued];
  const [typical] = await Promise.all([
    typicalJobTimes(db, workspaceId, all, now),
    nameMachines(db, workspaceId, envs),
  ]);
  for (const job of all) job.typical = typical.get(typicalKey(job)) ?? null;
  return { environments: [...envs.values()], running, queued };
}

/** Where one of the workspace's jobs lives on GitHub, or null when it isn't the workspace's. */
export async function jobSource(db: Db, workspaceId: string, jobId: number) {
  const [row] = await db
    .select({ installationId: timing.installationId, repository: timing.repositoryFullName })
    .from(timing)
    .where(and(eq(timing.id, jobId), inWorkspace(workspaceId)))
    .limit(1);
  return row ?? null;
}

/** The part's jobs as a group, with what a run's result and times need. */
const groupOf = ({ pick, ...part }: RunPart): JobGroup => ({
  ...part,
  repository: "",
  jobs: pick ? 0 : 1,
  job_ms: null,
  routed: pick,
  envs: null,
});

/**
 * Each workflow's whole-run times, by workflowKey, for the Performance page: like a job's times,
 * from its newest successful runs, but first job queued to last job finished. Its wait is the time
 * no job was running (waitingMs). `prior` is the window before's successful runs, for the trend.
 */
function workflowTimes(current: RunSummary[], prior: Map<string, Wall[]> | null) {
  const finished = new Map<string, number>();
  for (const summary of current)
    if (summary.status === "completed" && summary.conclusion !== "cancelled")
      finished.set(summary.workflow, (finished.get(summary.workflow) ?? 0) + 1);
  const bucket = (runs: Wall[] = [], total = runs.length) => ({
    runs: total,
    successes: runs.length,
    samples: runs.map((run) => ({
      completedAt: run.updatedAt,
      runMs: run.wallMs!,
      waitMs: run.waitMs,
    })),
  });
  const walls = successfulWalls(current);
  return new Map(
    [...finished].map(([key, total]) => [
      key,
      statOf(bucket(walls.get(key), total), prior ? bucket(prior.get(key)) : undefined),
    ]),
  );
}

/** What a run's time trend needs of it, small enough to cache. */
type Wall = Pick<RunSummary, "updatedAt" | "wallMs" | "waitMs">;

/**
 * Each workflow's successful runs in the window before, for trends. That window has ended, so
 * they're kept a while (src/report-cache.ts) rather than read again on every load.
 */
async function priorWalls(
  db: Db,
  workspaceId: string,
  prior: Window,
  filters: RunFilters,
  source: JobSource,
) {
  const window = settledWindow(prior);
  const key = JSON.stringify(["prior-walls", source.owner, window.from, window.to, filters]);
  const entries = await cached(key, SETTLED_MS, async () => {
    const rows = await readRuns(source, window);
    const parts = await readRunParts(db, workspaceId, window, filters, source);
    return [...successfulWalls(summarize(rows, parts.map(groupOf), { filters }))].map(
      ([workflow, runs]) =>
        [
          workflow,
          runs.map(({ updatedAt, wallMs, waitMs }) => ({ updatedAt, wallMs, waitMs })),
        ] as const,
    );
  });
  return new Map<string, Wall[]>(entries);
}

export type { PerformanceReport };

const NO_COST = { usd: null, environments: [], fastest: null, runMs: 0, spentUsd: 0 };

/**
 * The Performance page: job times per runner, plus each workflow's whole-run times, cost per run
 * and fastest runner (src/reports/workflow-compare.ts).
 */
export async function performanceReport(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  filters: RunFilters = {},
  { source = d1Source(db, workspaceId) }: { source?: JobSource } = {},
): Promise<PerformanceReport> {
  // One after another: together they would queue up in D1 as one long read does.
  const report = await jobTimesReport(db, workspaceId, window, filters, { source });
  const { runs, costs } = await readWindow();
  const prior = hasTrend(window)
    ? await priorWalls(db, workspaceId, window.prior, filters, source)
    : null;
  const walls = workflowTimes(runs, prior);
  return {
    ...report,
    workflows: report.workflows.map((row) => {
      const key = workflowKey(row.repositoryId, row.workflow);
      return {
        ...row,
        wall: walls.get(key) ?? null,
        ...(costs.get(key) ?? NO_COST),
      };
    }),
  };

  // On its own, so a long window's jobs are out of memory before the window before's are read.
  async function readWindow() {
    const rows = await readRuns(source, window);
    const parts = await readRunParts(db, workspaceId, window, filters, source);
    return {
      costs: await workflowCosts(db, workspaceId, parts),
      runs: summarize(rows, parts.map(groupOf), { filters }),
    };
  }
}

// Job times: how long each workflow and job usually takes on each runner environment, over a
// rolling window, for the dashboard's Job times page. Read from job_timing (src/ingest/job-timings.ts),
// which already stores every finished job. Medians don't add up across days, but each job's newest
// SAMPLE_CAP runs do, so a finished day is kept as those (saved-days.ts).
//
// Database cost: the summary reads a job_report_day row per finished day, and the rest of the window
// as a range of job_timing_installation_idx (the workspace's installations, completed in the window),
// a day at a time for a busy workspace (day-reads.ts), and never a scan of the table. Filtered, it
// also looks up each run (saved-jobs.ts). The detail is a range of job_timing_job_idx. job-times.test.ts checks
// the rows D1 reads.
import { DAY_MS, RAW_RETENTION_DAYS } from "../time.ts";
import { and, eq, gte, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";
import type {
  RunStep,
  Confidence,
  Environment,
  EnvironmentSummary,
  HistoryJob,
  JobRow,
  JobRun,
  JobTimesReport,
  RunFilters,
  Stat,
  TypicalTime,
  WorkflowRow,
} from "@relayrunner/api-types";
import { hasRunFilters, interpolate, runAgent } from "@relayrunner/api-types";
import { type Db, schema } from "../db/index.ts";
import { cachedPrior } from "../report-cache.ts";
import {
  before,
  countIf,
  finishedIn,
  inWorkspace,
  type JobOwner,
  LABELS_TEXT,
  matrixName,
  NOT_PICKED_UP,
  OK,
  RAN,
  SAMPLES,
  windowWhere,
} from "./job-sql.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source, type JobSource } from "./job-source.ts";
import { readSavedDays, type SavedReport } from "./saved-days.ts";
import { eachJob, type JobKind } from "./saved-jobs.ts";
import { environmentFor, MACHINE, nameMachines } from "./environments.ts";
import { jobFilterSql } from "./run-filters.ts";
import { type SetupItem, sortSteps } from "./step-phases.ts";
import {
  hasTrend,
  lastDays,
  type ReportWindow,
  type Window,
  windowDays,
  withPrior,
} from "./report-window.ts";
import { inWorkspace as machineInWorkspace } from "../machines/machines.ts";
import { readJobTypes } from "../ai/job-type.ts";

// The report's shapes live in @relayrunner/api-types, shared with the dashboard.
export type {
  Confidence,
  Environment,
  EnvironmentSummary,
  JobRow,
  JobTimesReport,
  Stat,
  WorkflowRow,
};

const table = schema.jobTiming;

/** Newest successful runs kept per job and environment, so a busy job reflects its latest code. */
export const SAMPLE_CAP = 50;
/** Under this many runs a time is shown greyed and never compared. */
export const FEW_RUNS = 5;
/** Under this many runs a time is low confidence. */
export const ENOUGH_RUNS = 20;
/** Shared jobs a runner needs before it's compared with the baseline: one job is an anecdote. */
export const MIN_SHARED_JOBS = 3;
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 30;

export function confidence(samples: number): Confidence {
  if (samples === 0) return "none";
  if (samples < FEW_RUNS) return "few";
  if (samples < ENOUGH_RUNS) return "low";
  return "ok";
}

/** The q-quantile (0..1) of ascending values, rounded, or null when there are none. */
export function quantile(sorted: number[], q: number): number | null {
  return sorted.length ? Math.round(interpolate(sorted, q)) : null;
}

interface Sample {
  completedAt: number;
  runMs: number;
  waitMs: number | null;
}

export interface Bucket {
  runs: number;
  successes: number;
  samples: Sample[];
}

export function emptyBucket(): Bucket {
  return { runs: 0, successes: 0, samples: [] };
}

// Newest first, at most SAMPLE_CAP: a run outside a child's newest can't be in its parent's.
function newestOf(samples: Sample[]) {
  return samples.sort((a, b) => b.completedAt - a.completedAt).slice(0, SAMPLE_CAP);
}

export function mergeInto(into: Bucket, from: Bucket) {
  into.runs += from.runs;
  into.successes += from.successes;
  into.samples = newestOf(into.samples.concat(from.samples));
}

export function bucketOf(row: { runs: number; successes: number; samples: string | null }): Bucket {
  return {
    runs: Number(row.runs),
    successes: Number(row.successes),
    samples: newestOf(parseSamples(row.samples)),
  };
}

const ascending = (a: number, b: number) => a - b;
const medianRun = (samples: Sample[]) => quantile(samples.map((s) => s.runMs).sort(ascending), 0.5);

/** How much slower `now` is than `before` as a fraction, when both have FEW_RUNS+ samples. */
function trendOf(now: Sample[], before: Sample[] | undefined) {
  if (!before || now.length < FEW_RUNS || before.length < FEW_RUNS) return null;
  const recent = medianRun(now);
  const older = medianRun(newestOf([...before]));
  return recent !== null && older ? Math.round(((recent - older) / older) * 100) / 100 : null;
}

/**
 * Times from a bucket's newest SAMPLE_CAP successful runs (kept newest first by mergeInto), with
 * the trend against `prior`, the same runs in the window before.
 */
export function statOf(bucket: Bucket, prior?: Bucket): Stat {
  const newest = newestOf([...bucket.samples]);
  const runs = newest.map((s) => s.runMs).sort(ascending);
  const waits = newest
    .map((s) => s.waitMs)
    .filter((ms): ms is number => ms !== null)
    .sort(ascending);
  const trend = trendOf(newest, prior?.samples);
  return {
    runs: bucket.runs,
    successes: bucket.successes,
    samples: newest.length,
    confidence: confidence(newest.length),
    medianMs: quantile(runs, 0.5),
    p90Ms: quantile(runs, 0.9),
    waitMs: quantile(waits, 0.5),
    trend,
  };
}

/** A row of windowQuery. */
export interface WindowRow {
  repository_id: number;
  repository: string;
  workflow_name: string | null;
  name: string;
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  runs: number;
  successes: number;
  /** `completedAt:runMs:waitMs` per successful run, comma separated; waitMs may be empty. */
  samples: string | null;
}

/**
 * The window's aggregate, a single range read of job_timing_installation_idx: the owner's
 * installation, completed since `since`. Measured on D1, it reads about 2 rows per row in the
 * window (the range plus SQLite's GROUP BY sorter, which D1 counts too), however big the table
 * is. A single statement over a MATERIALIZED window with row_number() caps reads more, since D1
 * also counts the temp table and the window sorts, so the SAMPLE_CAP cut happens in TypeScript.
 */
export function windowQuery(owner: JobOwner, since: Date, until?: number) {
  return sql`
    select ${table.repositoryId} as repository_id, min(${table.repositoryFullName}) as repository,
      ${table.workflowName} as workflow_name, ${table.name} as name, ${LABELS_TEXT} as labels,
      ${table.runnerGroupName} as runner_group_name, ${table.machineId} as machine_id,
      count(*) as runs, ${countIf(OK)} as successes, ${SAMPLES} as samples
    from ${table} where ${windowWhere(owner, since, until)}
    group by ${table.repositoryId}, ${table.workflowName}, ${table.name}, ${table.labels},
      ${table.runnerGroupName}, ${table.machineId}`;
}

/** A row of missedQuery. */
export interface MissedRow {
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  missed: number;
}

/** The window's missed jobs (NOT_PICKED_UP) by where they were sent, from the same index range. */
export function missedQuery(owner: JobOwner, since: Date, until?: number) {
  return sql`
    select ${LABELS_TEXT} as labels, ${table.runnerGroupName} as runner_group_name,
      ${table.machineId} as machine_id, count(*) as missed
    from ${table}
    where ${finishedIn(owner, { from: since.getTime(), to: until })} and ${NOT_PICKED_UP}
    group by ${table.labels}, ${table.runnerGroupName}, ${table.machineId}`;
}

export function parseSamples(text: string | null): Sample[] {
  if (!text) return [];
  return text.split(",").map((part) => {
    const [completedAt, runMs, waitMs] = part.split(":");
    return {
      completedAt: Number(completedAt),
      runMs: Math.max(0, Number(runMs)),
      waitMs: waitMs ? Math.max(0, Number(waitMs)) : null,
    };
  });
}

/** What the report reads of a stretch of its window. */
interface JobTimesRows {
  rows: WindowRow[];
  missed: MissedRow[];
}

const readJobTimes = async (
  { owner, all }: JobSource,
  { from, to }: Window,
): Promise<JobTimesRows> => ({
  rows: await all<WindowRow>(windowQuery(owner, new Date(from), to)),
  missed: await all<MissedRow>(missedQuery(owner, new Date(from), to)),
});

/**
 * readJobTimes for the window: finished days as saved (saved-days.ts), and the rest of a busy
 * workspace's days one by one (day-reads.ts). Saved days are summed over every run, so filters add up
 * single jobs instead. collect() adds the parts up.
 */
const readJobTimesDays = async (
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters,
  source: JobSource,
) => {
  if (hasRunFilters(filters))
    return [await filteredJobTimes(db, workspaceId, window, filters, source)];
  return readSavedDays(db, workspaceId, savedJobTimes, window, {
    read: (stretch) => readJobsByDay(source, stretch, (part) => readJobTimes(source, part)),
  });
};

/** A finished day, with only the samples the report can use. */
export const savedJobTimes: SavedReport<JobTimesRows> = {
  report: "job-times",
  version: 1,
  days: RAW_RETENTION_DAYS,
  read: async (db, installationId, day) => {
    const { rows, missed } = await readJobTimes(d1Source(db, installationId), day);
    return { rows: rows.map((row) => ({ ...row, samples: newestSamples(row.samples) })), missed };
  },
};

/** readJobTimes for the workspace's jobs that match the filters. */
async function filteredJobTimes(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters,
  source: JobSource,
): Promise<JobTimesRows> {
  type Found = { runs: number; successes: number; missed: number; samples: string[] };
  const found = new Map<JobKind, Found>();
  await eachJob(db, workspaceId, window, { filters, source }, (job) => {
    let sums = found.get(job.kind);
    if (!sums) found.set(job.kind, (sums = { runs: 0, successes: 0, missed: 0, samples: [] }));
    if (job.missed) sums.missed += 1;
    if (!job.ran) return;
    sums.runs += 1;
    if (!job.ok) return;
    sums.successes += 1;
    sums.samples.push(`${job.completedAt}:${job.runMs}:${job.waitMs ?? ""}`);
    if (sums.samples.length >= 2 * SAMPLE_CAP) sums.samples = newest(sums.samples);
  });
  const rows = [...found].map(([kind, { samples, ...sums }]) => ({
    repository_id: kind.repositoryId,
    repository: kind.repository,
    workflow_name: kind.workflow,
    name: kind.name,
    labels: kind.labels,
    runner_group_name: kind.runnerGroupName,
    machine_id: kind.machineId,
    ...sums,
    samples: newest(samples).join(",") || null,
  }));
  return { rows: rows.filter((row) => row.runs), missed: rows.filter((row) => row.missed) };
}

/** SAMPLES' text cut to the newest SAMPLE_CAP. */
export const newestSamples = (text: string | null) => text && newest(text.split(",")).join(",");

/** SAMPLES' parts cut to the newest SAMPLE_CAP. Each starts with when its run completed. */
const newest = (parts: string[]) =>
  parts.length <= SAMPLE_CAP
    ? parts
    : parts.sort((a, b) => parseInt(b, 10) - parseInt(a, 10)).slice(0, SAMPLE_CAP);

export type Buckets = Map<string, Bucket>;

export function addBucket(buckets: Buckets, envKey: string, bucket: Bucket) {
  const into = buckets.get(envKey) ?? emptyBucket();
  mergeInto(into, bucket);
  buckets.set(envKey, into);
}

export function statsOf(buckets: Buckets, prior?: Buckets): Record<string, Stat> {
  return Object.fromEntries(
    [...buckets].map(([key, bucket]) => [key, statOf(bucket, prior?.get(key))]),
  );
}

type WorkflowBuckets = {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  jobs: Map<string, Buckets>;
};

/** The window's rows as buckets by environment: in total, and per workflow and job. */
function collect(rows: WindowRow[], envs: Map<string, Environment>) {
  const totals: Buckets = new Map();
  // repo + workflow -> job name -> buckets by env
  const workflows = new Map<string, WorkflowBuckets>();
  for (const row of rows) {
    const env = environmentFor(
      JSON.parse(row.labels) as string[],
      row.runner_group_name,
      row.machine_id,
    );
    if (!envs.has(env.key)) envs.set(env.key, env);
    const bucket = bucketOf(row);
    const id = `${row.repository_id}\u001f${row.workflow_name ?? ""}`;
    let workflow = workflows.get(id);
    if (!workflow) {
      workflow = {
        repositoryId: row.repository_id,
        repository: row.repository,
        workflow: row.workflow_name,
        jobs: new Map(),
      };
      workflows.set(id, workflow);
    }
    addBucket(totals, env.key, bucket);
    const jobBuckets = workflow.jobs.get(row.name) ?? new Map();
    addBucket(jobBuckets, env.key, bucket);
    workflow.jobs.set(row.name, jobBuckets);
  }
  return { totals, workflows };
}

/** A matrix job's buckets: its legs' merged. */
function matrixBuckets(jobs: Map<string, Buckets> | undefined, base: string) {
  const merged: Buckets = new Map();
  for (const [name, buckets] of jobs ?? [])
    if (matrixName(name) === base)
      for (const [key, bucket] of buckets) addBucket(merged, key, bucket);
  return merged;
}

/**
 * Against the baseline on shared jobs: the median of the median ratios over every leaf job that ran
 * FEW_RUNS+ times on both, so one job with a cold cache or a different workload can't swing it.
 * Null under MIN_SHARED_JOBS shared jobs.
 */
export function versusBaseline(jobs: Record<string, Stat>[], envKey: string, baseline: string) {
  const logs: number[] = [];
  for (const byEnv of jobs) {
    const mine = byEnv[envKey];
    const base = byEnv[baseline];
    if (!mine?.medianMs || !base?.medianMs) continue;
    if (mine.samples < FEW_RUNS || base.samples < FEW_RUNS) continue;
    logs.push(Math.log(mine.medianMs / base.medianMs));
  }
  if (logs.length < MIN_SHARED_JOBS) return null;
  // In log space, so with an even count 2× faster and 2× slower meet at even. Not quantile(),
  // which rounds to whole milliseconds.
  logs.sort(ascending);
  const middle = logs.length / 2;
  const log = logs.length % 2 ? logs[Math.floor(middle)] : (logs[middle - 1] + logs[middle]) / 2;
  return { ratio: Math.round(Math.exp(log) * 100) / 100, sharedJobs: logs.length };
}

/**
 * The workspace's job times in the window, with a trend against its prior window. Jobs that aren't
 * in a saved day come from `source`, and everything else from D1.
 */
export async function jobTimesReport(
  db: Db,
  workspaceId: string,
  window: ReportWindow = withPrior(lastDays(DEFAULT_DAYS)),
  filters: RunFilters = {},
  {
    source = d1Source(db, workspaceId),
    now = Date.now(),
  }: { source?: JobSource; now?: number } = {},
): Promise<JobTimesReport> {
  const trend = hasTrend(window, now);
  const days = await readJobTimesDays(db, workspaceId, window, filters, source);
  // The window before, for each time's trend: the same read again, a range just as long, once the
  // first is done. It has ended, so its rows are kept a while (src/report-cache.ts).
  const priorRows = trend
    ? await cachedPrior("prior-times", source.owner, window.prior, filters, async (prior) => {
        const days = await readJobTimesDays(db, workspaceId, prior, filters, source);
        return days.flatMap((day) => day.rows);
      })
    : [];
  const rows = days.flatMap((day) => day.rows);

  const envs = new Map<string, Environment>();
  // A runner that missed every job it was sent still gets a row: that's when it matters most.
  const missed = new Map<string, number>();
  for (const row of days.flatMap((day) => day.missed)) {
    const env = environmentFor(
      JSON.parse(row.labels) as string[],
      row.runner_group_name,
      row.machine_id,
    );
    if (!envs.has(env.key)) envs.set(env.key, env);
    missed.set(env.key, (missed.get(env.key) ?? 0) + Number(row.missed));
  }
  const { totals, workflows } = collect(rows, envs);
  // Runners seen only in the window before don't get a row.
  const prior = trend ? collect(priorRows, new Map()) : null;

  const [types] = await Promise.all([
    readJobTypes(db, workspaceId),
    nameMachines(db, workspaceId, envs),
  ]);

  const leafStats: Record<string, Stat>[] = [];
  const workflowRows: WorkflowRow[] = [...workflows].map(([id, workflow]) => {
    const priorJobs = prior?.workflows.get(id)?.jobs;
    const leaves = new Map<string, JobRow>();
    const matrices = new Map<string, { buckets: Buckets; legs: JobRow[] }>();
    for (const [name, buckets] of workflow.jobs) {
      const type = types(workflow.repositoryId, workflow.workflow, name);
      const row: JobRow = {
        name,
        byEnvironment: statsOf(buckets, priorJobs?.get(name)),
        ...(type && { type }),
      };
      leafStats.push(row.byEnvironment);
      const base = matrixName(name);
      if (base) {
        const matrix = matrices.get(base) ?? { buckets: new Map(), legs: [] as JobRow[] };
        for (const [key, bucket] of buckets) addBucket(matrix.buckets, key, bucket);
        matrix.legs.push(row);
        matrices.set(base, matrix);
      } else leaves.set(name, row);
    }
    // A lone leg stays a plain row: there's nothing to group.
    for (const [base, matrix] of matrices) {
      if (matrix.legs.length === 1) leaves.set(matrix.legs[0].name, matrix.legs[0]);
      else
        leaves.set(base, {
          name: base,
          ...(matrix.legs[0].type && { type: matrix.legs[0].type }),
          byEnvironment: statsOf(matrix.buckets, priorJobs && matrixBuckets(priorJobs, base)),
          legs: sortByRuns(matrix.legs),
        });
    }
    return {
      repositoryId: workflow.repositoryId,
      repository: workflow.repository,
      workflow: workflow.workflow,
      jobs: sortByRuns([...leaves.values()]),
    };
  });

  const environments = [...envs.values()].map((env) => ({
    ...env,
    stat: statOf(totals.get(env.key) ?? emptyBucket(), prior?.totals.get(env.key)),
    missed: missed.get(env.key) ?? 0,
    versus: null as EnvironmentSummary["versus"],
  }));
  environments.sort((a, b) => b.stat.runs - a.stat.runs);
  // ubuntu-latest is the yardstick most people know; otherwise the busiest environment.
  const baseline =
    environments.find((env) => env.key === "github:linux-2-core")?.key ??
    environments[0]?.key ??
    null;
  if (baseline)
    for (const env of environments)
      if (env.key !== baseline) env.versus = versusBaseline(leafStats, env.key, baseline);

  return {
    days: windowDays(window),
    trend,
    sampleCap: SAMPLE_CAP,
    fewRuns: FEW_RUNS,
    minSharedJobs: MIN_SHARED_JOBS,
    baseline,
    environments,
    workflows: sortBy(workflowRows, (row) => row.jobs.reduce((sum, job) => sum + runsOf(job), 0)),
  };
}

function runsOf(row: { byEnvironment: Record<string, Stat> }) {
  return Object.values(row.byEnvironment).reduce((sum, stat) => sum + stat.runs, 0);
}

// Most first, each total worked out once.
function sortBy<T>(rows: T[], total: (row: T) => number) {
  const totals = new Map(rows.map((row) => [row, total(row)]));
  return rows.sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0));
}

// Busiest first, then by name.
function sortByRuns(rows: JobRow[]) {
  return sortBy(
    rows.sort((a, b) => a.name.localeCompare(b.name)),
    runsOf,
  );
}

export const JOB_RUN_COLUMNS = {
  id: table.id,
  runId: table.runId,
  runAttempt: table.runAttempt,
  labels: table.labels,
  runnerGroupName: table.runnerGroupName,
  machineId: table.machineId,
  conclusion: table.conclusion,
  queuedAt: table.queuedAt,
  startedAt: table.startedAt,
  completedAt: table.completedAt,
};

type JobRunRow = Pick<typeof table.$inferSelect, keyof typeof JOB_RUN_COLUMNS>;

export function jobRunOf(row: JobRunRow, env?: Environment): JobRun | null {
  if (!row.startedAt || !row.completedAt) return null;
  return {
    id: row.id,
    runId: row.runId,
    runAttempt: row.runAttempt,
    environment: (env ?? environmentFor(row.labels, row.runnerGroupName, row.machineId)).key,
    conclusion: row.conclusion,
    queuedAt: row.queuedAt?.getTime() ?? null,
    startedAt: row.startedAt.getTime(),
    completedAt: row.completedAt.getTime(),
  };
}

const workflowRun = schema.workflowRun;

/**
 * Jobs as a job list shows them, newest finished first, at most `limit`, with their run's commit,
 * branch and pull request. The limit applies before the join, so only the listed jobs look up their
 * run.
 */
export function jobListQuery(db: Db, where: SQL, limit: number) {
  const jobs = db
    .select({
      ...JOB_RUN_COLUMNS,
      repositoryId: table.repositoryId,
      repository: table.repositoryFullName,
      workflow: table.workflowName,
      name: table.name,
      usage: table.usage,
    })
    .from(table)
    .where(where)
    .orderBy(sql`${table.completedAt} desc`)
    .limit(limit)
    .as("jobs");
  return db
    .select({
      ...jobs._.selectedFields,
      sha: workflowRun.headSha,
      actor: workflowRun.actorLogin,
      branch: workflowRun.headBranch,
      defaultBranch: workflowRun.defaultBranch,
      pullRequest: workflowRun.pullRequestNumber,
      title: workflowRun.displayTitle,
      agent: workflowRun.agent,
    })
    .from(jobs)
    .leftJoin(
      workflowRun,
      and(eq(workflowRun.id, jobs.runId), eq(workflowRun.runAttempt, jobs.runAttempt)),
    )
    .orderBy(sql`${jobs.completedAt} desc`);
}

type JobListRow = Awaited<ReturnType<typeof jobListQuery>>[number];

/** A job list's row, or null for a job no runner finished. */
export function historyJobOf(row: JobListRow, env?: Environment): HistoryJob | null {
  const run = jobRunOf(row, env);
  if (!run) return null;
  // The run's converted fields replace the raw ones; labels and the like only made `run`.
  const { labels: _l, runnerGroupName: _g, machineId: _m, usage, agent, ...rest } = row;
  return {
    ...rest,
    ...run,
    agent: runAgent(agent, row.branch),
    ...(usage && { usage }),
  };
}

/** Most jobs the job list returns. */
const JOB_LIMIT = 500;

/**
 * The workspace's jobs a runner finished in the window, newest first, at most JOB_LIMIT, for the
 * History page's job list: one range of job_timing_installation_idx, read newest first.
 */
export async function recentJobs(
  db: Db,
  workspaceId: string,
  window: Window = lastDays(DEFAULT_DAYS),
  filters: RunFilters = {},
): Promise<{ days: number; environments: Environment[]; jobs: HistoryJob[]; truncated: boolean }> {
  const where = sql`${windowWhere(workspaceId, new Date(window.from), window.to)} and ${jobFilterSql(filters)}`;
  const rows = await jobListQuery(db, where, JOB_LIMIT + 1);
  const days = windowDays(window);

  const envs = new Map<string, Environment>();
  const jobs = rows.slice(0, JOB_LIMIT).flatMap((row): HistoryJob[] => {
    const env = environmentFor(row.labels, row.runnerGroupName, row.machineId);
    const job = historyJobOf(row, env);
    if (!job) return [];
    if (!envs.has(env.key)) envs.set(env.key, env);
    return [job];
  });
  await nameMachines(db, workspaceId, envs);
  return { days, environments: [...envs.values()], jobs, truncated: rows.length > JOB_LIMIT };
}

/**
 * One job's runs in the window, newest first, for the detail chart: a range of job_timing_job_idx.
 * `name` may be a matrix job's shared name, which takes in all its legs.
 */
export async function jobRuns(
  db: Db,
  workspaceId: string,
  job: { repositoryId: number; workflow: string | null; name: string; matrix: boolean },
  window: Window = lastDays(DEFAULT_DAYS),
): Promise<{ days: number; runs: JobRun[]; steps: RunStep[] }> {
  const days = windowDays(window);
  const name = job.matrix
    ? // Every `name (…)`: a range on the index, unlike LIKE.
      and(gte(table.name, `${job.name} (`), sql`${table.name} < ${`${job.name} )`}`)
    : eq(table.name, job.name);
  const where = and(
    eq(table.repositoryId, job.repositoryId),
    job.workflow === null ? isNull(table.workflowName) : eq(table.workflowName, job.workflow),
    name,
    gte(table.completedAt, new Date(window.from)),
    lt(table.completedAt, new Date(window.to)),
    inWorkspace(workspaceId),
    RAN,
  );
  const [rows, steps] = await Promise.all([
    db
      .select(JOB_RUN_COLUMNS)
      .from(table)
      .where(where)
      .orderBy(sql`${table.completedAt} desc`)
      .limit(500),
    averageSteps(db, where, workspaceId, job),
  ]);
  const runs = rows.flatMap((row) => {
    const run = jobRunOf(row);
    return run ? [run] : [];
  });
  return { days, runs, steps };
}

/**
 * The average time of each step over the successful runs in `where` that reported steps, in the
 * order steps run. Failed runs stop early, so like the medians they're left out. A step a run
 * skipped counts as no time for it.
 */
async function averageSteps(
  db: Db,
  where: SQL | undefined,
  workspaceId: string,
  job: { repositoryId: number; workflow: string | null; name: string },
): Promise<RunStep[]> {
  const ok = and(where, eq(table.conclusion, "success"), isNotNull(table.steps));
  const [rows, types] = await Promise.all([
    db.all<{ name: string; seconds: number; runs: number; at: number }>(sql`
    select step.value ->> 0 as name, sum(cast(step.value ->> 1 as double precision)) as seconds,
      min(cast(step.key as bigint)) as at,
      (select count(*) from ${table} where ${ok}) as runs
    from ${table}, json_each(${table.steps}) as step
    where ${ok}
    group by step.value ->> 0
    order by at`),
    readJobTypes(db, workspaceId),
  ]);
  const type = types(job.repositoryId, job.workflow, job.name);
  const { parts, cached } = sortSteps(
    rows.map((row) => row.name),
    type,
  );
  return rows.map((row) => {
    const part = parts.get(row.name)!;
    return {
      name: row.name,
      part,
      ms: Math.round((Number(row.seconds) * 1000) / Number(row.runs)),
      ...(cached.has(part as SetupItem) && { cache: true as const }),
    };
  });
}

/**
 * The jobs machines ran in the window, `machines` being a list of ids or a subquery for one: a range
 * of the partial job_timing_machine_idx per machine, so only machine jobs are read. A member's
 * machine also runs other workspaces' jobs (#318), so only this workspace's installation counts.
 */
export const machineWindowWhere = (
  workspaceId: string,
  machines: SQL,
  since: Date,
  until?: number,
) =>
  sql`${table.machineId} in (${machines})
    and ${table.installationId} = (
      select ${schema.workspace.installationId} from ${schema.workspace}
      where ${schema.workspace.id} = ${workspaceId})
    and ${table.completedAt} >= ${since.getTime()}${before(until)}
    and ${RAN}`;

/** Machines per statement: D1 allows 100 parameters, and the rest of the query binds a few. */
const MACHINES_PER_QUERY = 80;

/**
 * Each of the workspace's machines' jobs in the window, for its card on the Runners page: a range
 * of the partial job_timing_machine_idx per machine, so only machine jobs are read. The ids are
 * read first, because with a subquery for them Postgres reads every workspace's machine jobs.
 */
export async function machineJobTimes(
  db: Db,
  workspaceId: string,
  days = DEFAULT_DAYS,
  now = Date.now(),
): Promise<{ days: number; machines: Record<string, Stat> }> {
  const since = new Date(now - days * DAY_MS);
  const machines = await db
    .select({ id: schema.machine.id })
    .from(schema.machine)
    .where(machineInWorkspace(db, workspaceId));
  const ids = machines.map(({ id }) => sql`${id}`);
  const lists = Array.from({ length: Math.ceil(ids.length / MACHINES_PER_QUERY) }, (_, i) =>
    sql.join(ids.slice(i * MACHINES_PER_QUERY, (i + 1) * MACHINES_PER_QUERY), sql`, `),
  );
  const found = await Promise.all(
    lists.map((list) =>
      db.all<{
        machine_id: string;
        runs: number;
        successes: number;
        samples: string | null;
      }>(sql`
        select ${table.machineId} as machine_id, count(*) as runs, sum(${OK}) as successes,
          ${SAMPLES} as samples
        from ${table}
        where ${machineWindowWhere(workspaceId, list, since)}
        group by ${table.machineId}`),
    ),
  );
  return {
    days,
    machines: Object.fromEntries(
      found.flat().map((row) => [row.machine_id, statOf(bucketOf(row))]),
    ),
  };
}

/** A job a typical time is asked for: one job of one workflow, on one runner environment. */
export interface TypicalJobKey {
  repositoryId: number;
  workflow: string | null;
  /** The job's name as GitHub shows it: a matrix leg is its own job (`test (node 24)`). */
  name: string;
  /** Its environment key (environmentFor), such as `machine:<id>` or `github:linux-2-core`. */
  environment: string;
}

/** The key typicalJobTimes' map uses for a job. */
export const typicalKey = (job: TypicalJobKey) =>
  [job.repositoryId, job.workflow ?? "", job.name, job.environment].join("\u001f");

/**
 * Newest successful runs read per job, across every environment it ran on. A busy job has thousands
 * in the window, and the Runners page asks for up to 200 jobs at once. The SAMPLE_CAP cut comes
 * after, so this leaves room for a job that runs in a few places.
 */
export const TYPICAL_RUNS = 200;

/** typicalJobTimes' statement. `asked` is JSON: `[repositoryId, workflow, name]` of each job. */
export function typicalQuery(workspaceId: string, asked: string, since: number) {
  // `is not distinct from`, since a job's workflow can be unknown.
  const newest = sql`select ${table.id} from ${table}
    where ${table.repositoryId} = cast(asked.value ->> 0 as bigint)
      and ${table.workflowName} is not distinct from asked.value ->> 1
      and ${table.name} = asked.value ->> 2 and ${table.completedAt} >= ${since}
      and ${inWorkspace(workspaceId)} and ${RAN} and ${OK}
    order by ${table.completedAt} desc limit ${TYPICAL_RUNS}`;
  return sql`
    select ${table.repositoryId} as repository_id, ${table.workflowName} as workflow_name,
      ${table.name} as name, ${table.labels} as labels,
      ${table.runnerGroupName} as runner_group_name, ${table.machineId} as machine_id,
      count(*) as runs, count(*) as successes, ${SAMPLES} as samples
    from json_each(${asked}) as asked cross join ${table} where ${table.id} in (${newest})
    group by ${table.repositoryId}, ${table.workflowName}, ${table.name}, ${table.labels},
      ${table.runnerGroupName}, ${table.machineId}`;
}

/**
 * Each job's typical time on its environment, keyed by typicalKey. A job with under FEW_RUNS
 * successful runs there, among its TYPICAL_RUNS newest in the window, has no entry, since a time that
 * thin isn't worth comparing with. Reads the end of a range of job_timing_job_idx per distinct job.
 */
export async function typicalJobTimes(
  db: Db,
  workspaceId: string,
  jobs: TypicalJobKey[],
  now = Date.now(),
): Promise<Map<string, TypicalTime>> {
  const typical = new Map<string, TypicalTime>();
  const wanted = new Set(jobs.map(typicalKey));
  // One lookup per job, whatever environments it's asked for on.
  const distinct = [
    ...new Map(jobs.map((job) => [typicalKey({ ...job, environment: "" }), job] as const)).values(),
  ];
  if (!distinct.length) return typical;
  const since = now - DEFAULT_DAYS * DAY_MS;
  // One bound value however many jobs there are, as D1 takes 100 per statement.
  const asked = JSON.stringify(
    distinct.map((job) => [job.repositoryId, job.workflow, job.name] as const),
  );
  const rows = await db.all<Omit<WindowRow, "repository">>(typicalQuery(workspaceId, asked, since));
  const buckets: Buckets = new Map();
  for (const row of rows) {
    const environment = environmentFor(
      JSON.parse(row.labels) as string[],
      row.runner_group_name,
      row.machine_id,
    ).key;
    const key = typicalKey({
      repositoryId: Number(row.repository_id),
      workflow: row.workflow_name,
      name: row.name,
      environment,
    });
    if (wanted.has(key)) addBucket(buckets, key, bucketOf(row));
  }
  for (const [key, bucket] of buckets) {
    const stat = statOf(bucket);
    if (stat.samples >= FEW_RUNS && stat.medianMs !== null && stat.p90Ms !== null)
      typical.set(key, { medianMs: stat.medianMs, p90Ms: stat.p90Ms, samples: stat.samples });
  }
  return typical;
}

/**
 * One job's typical time on one of the workspace's machines, or null under FEW_RUNS successful
 * runs there. For what a machine is handed with a job, so it can show elapsed against usual.
 */
export async function typicalJobTime(
  db: Db,
  workspaceId: string,
  job: { repositoryId: number; workflow: string | null; name: string; machineId: string },
  now = Date.now(),
): Promise<TypicalTime | null> {
  const { machineId, ...rest } = job;
  const key = { ...rest, environment: `${MACHINE}${machineId}` };
  const times = await typicalJobTimes(db, workspaceId, [key], now);
  return times.get(typicalKey(key)) ?? null;
}

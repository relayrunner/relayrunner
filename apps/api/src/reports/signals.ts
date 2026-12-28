/**
 * Signals: patterns in a workspace's CI that cost it time or money, each with the repos and
 * workflows it affects, for the Signals page. Every signal belongs to one area: speed (why CI is
 * slow), cost (why it costs this much) or complexity (whether it does more than it needs to).
 *
 * The hourly cron queues one task per installation that finished a job in the last two hours
 * (src/github/installation-tasks.ts). The task works out the installation's current UTC day from
 * job_timing and workflow_run, and yesterday too for the first hours after midnight so late
 * webhooks still land, and replaces those days' signal_day rows. The page then sums a few rows per
 * day, whatever the range, instead of reading every run. An installation with no rows yet gets the
 * last 30 days at once (LIVE_DAYS).
 *
 * The same rows hold the page's Breakdown: every counted job by who started its run, its workflow,
 * branch and trigger, and pull request runs by the folders their pull request changed
 * (src/checks/pull-request-paths.ts).
 *
 * A filtered page (one person, repo, workflow, branch or trigger) can't come from those rows, since
 * a signal's rows don't say who or what started their runs. It works the same queries out on the
 * spot instead, narrowed to the filter's runs, over at most LIVE_DAYS.
 * The runs behind one signal row come from the same queries too (signalRuns).
 *
 * Those queries run on D1 or on its copy in Postgres (job-source.ts), so they're written for both.
 * Pull requests' folders, prices and signal_day are only in D1.
 */
import { routeIdFromLabels } from "../routing/labels.ts";
import { billedMinutesReader, jobBilledMinutes } from "./billed-minutes.ts";
import { environmentFor } from "./environments.ts";
import { cents, SHORT_JOB_SECONDS } from "./runner-rates.ts";
import { minuteRate } from "./minute-rates.ts";
import {
  PICK,
  RAN_ON_RUNNER,
  BILLED_MINUTES,
  DURATION_MS,
  LABELS_TEXT,
  RUNNER_FAILED,
  WAIT_MS,
  countIf,
} from "./job-sql.ts";
import { PERSON, personOf } from "./run-filters.ts";
import { d1Source, type JobSource, selectRows } from "./job-source.ts";
import { savedStepSignals } from "./saved-step-signals.ts";
import {
  and,
  eq,
  exists,
  getTableColumns,
  gte,
  inArray,
  isNull,
  lt,
  notLike,
  type SQL,
  sql,
} from "drizzle-orm";
import { jsonColumn } from "../db/values.ts";
import {
  SIGNAL_BREAKDOWNS,
  SIGNALS,
  type Signal,
  type SignalBreakdown,
  type SignalBreakdownBy,
  type SignalBreakdownRow,
  type SignalId,
  type SignalRowRef,
  type SignalRun,
  type SignalRunsReport,
  type SignalsReport,
  type SignalTrend,
} from "@relayrunner/api-types";
import type { PriceBook } from "@relayrunner/providers";
import { changedRows, jsonStatements } from "../db/changed-rows.ts";
import { type Db, createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import type { ReportWindow } from "./report-window.ts";
import { LIVE_DAYS, DAY_MS, utcDay } from "../time.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import {
  type Part,
  partOf,
  SERVICE_CONTAINERS,
  SERVICE_WAIT,
  type StepTime,
} from "./step-phases.ts";

/**
 * What a filtered page narrows to: a Breakdown value, by view. Each is a fact about the whole run,
 * so a run's jobs all match or none do. A workflow is matched by name and a path is a folder of
 * one repo, so both come with their repo.
 */
export type SignalFilter = Partial<Record<SignalBreakdownBy, string>>;

/**
 * A report's whole UTC days, as signal_day keeps them: `start` up to `end` (UTC midnights), and
 * where the filter trend's days start.
 */
export interface DayRange {
  start: number;
  end: number;
  priorStart: number;
}

const dayCount = ({ start, end }: DayRange) => Math.round((end - start) / DAY_MS);

/** The last `days` UTC days, today included, against the days just before. */
export function lastUtcDays(days: number, now = Date.now()): DayRange {
  const end = utcDay(now) + DAY_MS;
  const start = end - days * DAY_MS;
  return { start, end, priorStart: start - days * DAY_MS };
}

/**
 * The UTC days nearest a window the dashboard worked out in the reader's time zone, such as this
 * month: each end to its nearest UTC midnight, and today included while the window runs to now.
 */
export function utcDaysOf(window: ReportWindow, now = Date.now()): DayRange {
  const nearest = (ms: number) => utcDay(ms + DAY_MS / 2);
  const today = utcDay(now);
  const end = window.to > today ? today + DAY_MS : nearest(window.to);
  const start = Math.min(nearest(window.from), end - DAY_MS);
  return { start, end, priorStart: Math.min(nearest(window.prior.from), start - DAY_MS) };
}

/** A range cut to the last `days` days, for reads from single jobs, its prior start moved as much. */
function atMost(range: DayRange, days: number, now: number): DayRange {
  const first = utcDay(now) - (days - 1) * DAY_MS;
  if (range.start >= first) return range;
  const start = Math.min(first, range.end - DAY_MS);
  return { ...range, start, priorStart: range.priorStart + start - range.start };
}

/** signal_day rows that hold every counted job, for the page's totals and the threshold. */
export const TOTAL = "total";
// How long after UTC midnight each run still works out yesterday, for late webhooks.
const LATE_MS = 3 * 60 * 60_000;
// Only installations that finished a job this recently get a run.
const ACTIVE_MS = 2 * 60 * 60_000;
// The hourly runs are spread over this many seconds, away from the top-of-hour purges: all at once
// they overloaded D1 every hour (each run reads 30 days of an installation's runs).
const SPREAD_SECONDS = 20 * 60;
// A job waited for a runner once it was queued this long before one took it: the same minute the
// History page marks as a long wait (LONG_WAIT_MS in the web app).
const QUEUE_WAIT_MS = 60_000;
// A run waited on its slowest job once that job ran this long after every other job finished.
const SLOWEST_JOB_MS = 60_000;
// A setup step counts toward serial-setup once it takes this long.
const SERIAL_SETUP_SECONDS = 20;
// Steps waiting for a service count once they take this long in a job.
const SERVICE_WAIT_SECONDS = 10;
// A run fans out once it starts this many jobs.
const FANOUT_JOBS = 10;
// A signal shows once it covers this many minutes and this share of all the range's job minutes.
const MIN_MINUTES = 30;
const MIN_SHARE = 0.01;
// Rows each signal lists, and the least time a row needs to be listed.
const MAX_ROWS = 5;
const MIN_ROW_MINUTES = 1;
// Breakdown values kept per day, repo and view; the rest share one row with an empty subject.
const MAX_DAY_VALUES = 25;
// Rows each Breakdown view lists before the rest are summed into one.
const MAX_BREAKDOWN_ROWS = 10;

const timing = schema.jobTiming;
const run = schema.workflowRun;
const day = schema.signalDay;
const paths = schema.pullRequestPaths;
const installation = schema.githubInstallation;

// Whether each of the installation's repos is private, by id, for the price of its minutes.
type Privacy = Map<number, boolean>;

/** Queues a signal rollup for each installation a workspace uses that finished a job lately. */
export async function enqueueSignalRollups(env: Env, now = Date.now()) {
  const db = createDb(env.DB);
  const installations = await db
    .select({ id: installation.id })
    .from(installation)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, installation.id))
    .where(
      and(
        isNull(installation.suspendedAt),
        exists(
          db
            .select({ one: sql`1` })
            .from(timing)
            .where(
              and(
                eq(timing.installationId, installation.id),
                gte(timing.completedAt, new Date(now - ACTIVE_MS)),
              ),
            ),
        ),
      ),
    );
  await enqueueInstallationTasks(
    env,
    installations.map(({ id }) => ({ kind: "signals", installationId: id })),
    SPREAD_SECONDS,
  );
}

/**
 * Works out one installation's signals for today (and yesterday, just after midnight), or the last
 * 30 days on its first run, and writes only the signal_day rows that changed: new and different
 * rows are upserted, and rows whose key no longer comes up are deleted. Most runs find most rows as
 * they were, and D1 bills each row written.
 */
export async function rollUpSignals(db: Db, installationId: number, now = Date.now()) {
  const recent = utcDay(now - LATE_MS);
  const [seen, prices, savedSteps] = await Promise.all([
    db
      .select({ day: day.day })
      .from(day)
      .where(eq(day.installationId, installationId))
      .limit(1)
      .then(([row]) => row),
    pricing(db, installationId, now),
    savedStepSignals(db, installationId, recent, utcDay(now)),
  ]);
  // The first run goes back LIVE_DAYS, in whole days.
  const since = seen ? recent : utcDay(now) - (LIVE_DAYS - 1) * DAY_MS;
  const rows = new Rows();
  const source = d1Source(db, installationId);
  await addAll({ db, source, ...prices, rows, installationId, since, filter: {}, savedSteps });
  const stored = seen
    ? await db
        .select({ ...getTableColumns(day), day: sql<number>`${day.day}` })
        .from(day)
        .where(and(eq(day.installationId, installationId), gte(day.day, new Date(since))))
    : [];
  const { changed, gone } = changedRows<InsertRow>(stored, rows.values(), rowId, [
    "repositoryFullName",
    "workflowPath",
    "runnerKey",
    "count",
    "runMs",
    "cost",
  ]);
  // Sent straight to D1: Drizzle's batch can't carry a raw statement.
  const d1 = db.$client;
  const statements = [
    ...jsonStatements(d1, DELETE_SQL, gone, [installationId]),
    ...jsonStatements(d1, UPSERT_SQL, changed, [installationId]),
    ...(savedSteps?.statements() ?? []),
  ];
  if (statements.length) await d1.batch(statements);
  return changed.length;
}

// A field of the row in `value`, as its column holds it.
const field = (name: keyof InsertRow) => jsonColumn(`value ->> '${name}'`, day[name]);

// `where true` lets SQLite tell the upsert's `on conflict` from a join on json_each.
const UPSERT_SQL = `
  insert into signal_day (installation_id, day, signal, repository_id, repository_full_name,
    subject, workflow_path, runner_key, count, run_ms, cost)
  select ?1, ${field("day")}, ${field("signal")}, ${field("repositoryId")},
    ${field("repositoryFullName")}, ${field("subject")}, ${field("workflowPath")},
    ${field("runnerKey")}, ${field("count")}, ${field("runMs")}, ${field("cost")}
  from json_each(?2) where true
  on conflict (installation_id, day, signal, repository_id, subject) do update set
    repository_full_name = excluded.repository_full_name, workflow_path = excluded.workflow_path,
    runner_key = excluded.runner_key, count = excluded.count, run_ms = excluded.run_ms,
    cost = excluded.cost`;

const DELETE_SQL = `
  delete from signal_day where installation_id = ?1
    and (day, signal, repository_id, subject) in (
      select ${field("day")}, ${field("signal")}, ${field("repositoryId")}, ${field("subject")}
      from json_each(?2))`;

type Scope = {
  db: Db;
  source: JobSource;
  book: PriceBook;
  rows: Sink;
  privacy: Privacy;
  installationId: number;
  since: number;
  // Only reports have an end. Apply it to the completion that sets the signal's day.
  until?: number;
  filter: SignalFilter;
  // Only the hourly rollup. Filtered reports and individual runs read their source directly.
  savedSteps?: Awaited<ReturnType<typeof savedStepSignals>>;
  // For signalRuns: addJobs lists this repo's short, waiting and runner-failed jobs one at a time.
  perJob?: string;
};

type PullRequestRef = { repositoryId: number | null; pullRequestNumber: number | null };
type PullRequests = Map<
  string,
  { repositoryId: number; pullRequestNumber: number; areas: string[]; docsOnly: boolean }
>;

const pullRequestKey = ({ repositoryId, pullRequestNumber }: PullRequestRef) =>
  `${repositoryId}:${pullRequestNumber}`;

// The folders each of these pull requests changed, where they've been read. Only D1 has them.
async function readPullRequests(
  { db, installationId }: Scope,
  refs: PullRequestRef[],
): Promise<PullRequests> {
  const wanted = new Map(
    refs
      .filter((ref) => ref.pullRequestNumber !== null)
      .map((ref) => [pullRequestKey(ref), [ref.repositoryId, ref.pullRequestNumber]]),
  );
  if (!wanted.size) return new Map();
  // `cross join` keeps SQLite on the list first, one key lookup each.
  const { repositoryId, pullRequestNumber, areas, docsOnly } = paths;
  const found = await selectRows(
    d1Source(db, installationId),
    { repositoryId, pullRequestNumber, areas, docsOnly },
    sql`from json_each(${JSON.stringify([...wanted.values()])}) as x cross join ${paths}
      where ${repositoryId} = cast(x.value ->> 0 as bigint)
        and ${pullRequestNumber} = cast(x.value ->> 1 as bigint)`,
  );
  return new Map(found.map((row) => [pullRequestKey(row), row]));
}

// Every signal, the totals and the Breakdown. Each query reads all the scope's jobs or runs, and D1
// runs one at a time, so they're sent one after another: sent together, they'd hold up every other
// query until the last is done.
async function addAll(scope: Scope) {
  const pullRequests = await addJobs(scope);
  await addSupersededRuns(scope);
  await addSameCommitRuns(scope);
  await addSlowestJobs(scope);
  await addStepJobs(scope);
  await addFlakyJobs(scope);
  await addDocsRuns(scope, pullRequests);
  await addWideRuns(scope);
}

// The price book and repo privacy a scope prices minutes with.
async function pricing(db: Db, installationId: number, now: number) {
  const [book, repos] = await Promise.all([
    loadWorkspacePriceBook(db, { installationId }, now),
    db
      .select({ id: schema.githubRepository.id, private: schema.githubRepository.private })
      .from(schema.githubRepository)
      .where(eq(schema.githubRepository.installationId, installationId)),
  ]);
  return { book, privacy: new Map(repos.map((repo) => [repo.id, repo.private])) as Privacy };
}

// The filter's conditions on a workflow_run row (always true for no filter). Jobs whose run we
// never saw match no filter. A folder is looked up in D1's own table, so a page filtered by one can
// only read D1 (routes/signals.ts).
function matching(filter: SignalFilter, alias: string) {
  const run = sql.raw(alias);
  const parts = [];
  if (filter.repository) parts.push(sql`${run}.repository_full_name = ${filter.repository}`);
  if (filter.workflow) parts.push(sql`${run}.workflow_name = ${filter.workflow}`);
  if (filter.person)
    parts.push(sql`coalesce(${run}.started_by_login, ${run}.actor_login) = ${filter.person}`);
  if (filter.branch) parts.push(sql`${run}.head_branch = ${filter.branch}`);
  // Re-runs count as their own trigger, as in the Breakdown.
  if (filter.trigger === "rerun") parts.push(sql`${run}.run_attempt > 1`);
  else if (filter.trigger)
    parts.push(sql`${run}.run_attempt = 1 and ${run}.event = ${filter.trigger}`);
  if (filter.path)
    parts.push(sql`exists (select 1 from pull_request_paths f, json_each(f.areas) a
      where f.repository_id = ${run}.repository_id
        and f.pull_request_number = ${run}.pull_request_number and a.value = ${filter.path})`);
  return parts.length ? sql`(${sql.join(parts, sql` and `)})` : sql`true`;
}

// The price of a minute on these labels in this repo, on the given day.
function rate(
  { book, privacy }: Scope,
  labels: string[],
  group: string | null,
  repositoryId: number,
  at: number,
) {
  return minuteRate(book, labels, group, privacy.get(repositoryId) ?? null, at);
}

// Jobs that share a day, a runner, a name and who and what started them, summed.
type JobGroup = {
  day: number;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string | null;
  job: string;
  labels: string;
  runnerGroupName: string | null;
  person: string | null;
  branch: string | null;
  trigger: string | null;
  pullRequestNumber: number | null;
  machineId: string | null;
} & Record<
  | "jobs"
  | "runs"
  | "runMs"
  | "billed"
  | "shortJobs"
  | "shortRunMs"
  | "shortBilled"
  | "waitedJobs"
  | "waitedMs"
  | "runnerFailedJobs"
  | "runnerFailedMs"
  | "runnerFailedBilled"
  | "jobId"
  | "runId"
  | "runAttempt",
  number
>;

// Runs may update after the range and still have jobs in it. Keep the other attempts and
// siblings that determine a signal, even when their own completions fall outside the range.
function jobInRange({ since, until }: Scope, at = sql`j.completed_at`) {
  return sql`${at} >= ${since}${until === undefined ? sql`` : sql` and ${at} < ${until}`}`;
}

// Every counted job (the usage report's filter) into the totals and the Breakdown; the short ones
// on a billed runner into short-jobs, with the unused part of their last minute as its time and
// cost; and the ones that waited for a runner into queue-waits, with the wait as its time. Picks
// (runs-on: relayrunner) only wait for RelayRunner, so they don't count as waiting. With
// `perJob`, only that repo's jobs for those three signals, one at a time with their runs. Answers what
// it read about the jobs' pull requests.
async function addJobs(scope: Scope) {
  const { source, rows, installationId, perJob } = scope;
  const isShort = sql`(${DURATION_MS} < ${SHORT_JOB_SECONDS * 1000})`;
  const waited = sql`(${WAIT_MS} >= ${QUEUE_WAIT_MS} and not ${PICK})`;
  // Only the lowest job id in each attempt needs to check job_timing_run_idx for a lower one
  // outside the window. CASE keeps that lookup to once per attempt even for a wide matrix.
  // A drilldown lists jobs without counting runs.
  const first = perJob
    ? sql`false`
    : sql`case when row_number() over (
        partition by ${timing.runId}, ${timing.runAttempt} order by ${timing.id}
      ) = 1 then not exists (
        select 1 from job_timing k
        where k.run_id = ${timing.runId} and k.run_attempt = ${timing.runAttempt} and k.id < ${timing.id}
          and k.started_at is not null and k.runner_name is not null
          and coalesce(k.conclusion, '') <> 'skipped'
      ) end`;
  const sumIf = (condition: SQL, value: SQL) =>
    sql`sum(case when ${condition} then ${value} else 0 end)`;
  // Re-runs count as their own trigger. The workflow's file comes from the run, since job_timing
  // doesn't know it, and the machine is the one every job ran on, if there was one. The job and run
  // ids are for `perJob`.
  // The run's installation keeps Postgres from reading every workspace's runs for the join.
  const jobs = sql`
    select ${timing.id}, ${timing.runId}, ${timing.runAttempt}, ${timing.repositoryId},
      ${timing.repositoryFullName}, ${timing.workflowName}, ${timing.name}, ${timing.labels},
      ${timing.runnerGroupName}, ${timing.machineId}, ${timing.queuedAt}, ${timing.startedAt},
      ${timing.completedAt}, ${timing.conclusion}, ${timing.ranSteps}, ${first} as first_job,
      ${PERSON} as person, ${run.headBranch} as branch, ${run.workflowPath}, ${run.pullRequestNumber},
      case when ${run.runAttempt} > 1 then 'rerun' else ${run.event} end as trigger
    from ${timing}
    left join ${run} on ${run.id} = ${timing.runId} and ${run.runAttempt} = ${timing.runAttempt}
      and ${run.installationId} = ${timing.installationId}
    where ${timing.installationId} = ${installationId} and ${jobInRange(scope, sql`${timing.completedAt}`)}
      and ${RAN_ON_RUNNER} and ${matching(scope.filter, '"workflow_run"')}
      ${
        perJob
          ? sql`and ${timing.repositoryFullName} = ${perJob}
              and (${isShort} or ${waited} or ${RUNNER_FAILED})`
          : sql``
      }`;
  const found = await source.all<JobGroup>(sql`
    select ${timing.completedAt} - ${timing.completedAt} % ${sql.raw(String(DAY_MS))} as day,
      ${timing.repositoryId} as "repositoryId", ${timing.workflowName} as workflow,
      ${timing.name} as job, ${LABELS_TEXT} as labels,
      ${timing.runnerGroupName} as "runnerGroupName",
      person, branch, trigger, pull_request_number as "pullRequestNumber",
      max(${timing.repositoryFullName}) as repository,
      max(workflow_path) as "workflowPath",
      count(*) as jobs, ${countIf(sql`first_job`)} as runs, sum(${DURATION_MS}) as "runMs",
      sum(${BILLED_MINUTES}) as billed,
      ${countIf(isShort)} as "shortJobs", ${sumIf(isShort, DURATION_MS)} as "shortRunMs",
      ${sumIf(isShort, BILLED_MINUTES)} as "shortBilled",
      ${countIf(waited)} as "waitedJobs", ${sumIf(waited, WAIT_MS)} as "waitedMs",
      ${countIf(RUNNER_FAILED)} as "runnerFailedJobs",
      ${sumIf(RUNNER_FAILED, DURATION_MS)} as "runnerFailedMs",
      ${sumIf(RUNNER_FAILED, BILLED_MINUTES)} as "runnerFailedBilled",
      case when count(${timing.machineId}) = count(*)
        and min(${timing.machineId}) = max(${timing.machineId})
        then min(${timing.machineId}) end as "machineId",
      min(${timing.id}) as "jobId", min(${timing.runId}) as "runId",
      min(${timing.runAttempt}) as "runAttempt"
    from (${jobs}) as job_timing
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10${perJob ? sql`, ${timing.id}` : sql``}`);
  // The folders each run's pull request changed, when we read them. Only the Breakdown shows them.
  const pullRequests: PullRequests = perJob ? new Map() : await readPullRequests(scope, found);
  const breakdown = new DayBreakdown();
  const waits = new DayWaits();
  const billedOn = billedMinutesReader();
  for (const { labels, ...group } of found) {
    const areas = pullRequests.get(pullRequestKey(group))?.areas ?? null;
    const row = { ...group, labels: JSON.parse(labels) as string[], areas };
    const at = row.day;
    const perMinute = rate(scope, row.labels, row.runnerGroupName, row.repositoryId, at);
    const where = { day: at, repositoryId: row.repositoryId, repository: row.repository };
    const cost = billedOn(row.labels, row.runnerGroupName, row.runMs, row.billed) * perMinute;
    const ref = perJob
      ? { runId: row.runId, runAttempt: row.runAttempt, jobId: row.jobId }
      : undefined;
    if (!ref) {
      rows.add({ ...where, signal: TOTAL, subject: "" }, row.jobs, row.runMs, cost);
      breakdown.add(where, row, { runs: row.runs, runMs: row.runMs, cost });
      if (row.waitedJobs) waits.add(where, row);
    } else if (row.waitedJobs) {
      // One job's wait: its own row, with no runner to name across jobs.
      const key = { ...where, signal: "queue-waits", subject: runnerSubject(row.labels) };
      rows.add(key, row.waitedJobs, row.waitedMs, 0, ref);
    }
    if (row.runnerFailedJobs) {
      rows.add(
        { ...where, signal: "runner-failures", subject: runnerSubject(row.labels) },
        row.runnerFailedJobs,
        row.runnerFailedMs,
        billedOn(row.labels, row.runnerGroupName, row.runnerFailedMs, row.runnerFailedBilled) *
          perMinute,
        ref,
      );
    }
    if (!perMinute || !row.shortJobs) continue;
    const unusedMs =
      billedOn(row.labels, row.runnerGroupName, row.shortRunMs, row.shortBilled) * 60_000 -
      row.shortRunMs;
    // Billed by the second: nothing went unused.
    if (unusedMs < 1) continue;
    rows.add(
      {
        ...where,
        signal: "short-jobs",
        subject: jobSubject(row.workflow, row.job),
        workflowPath: row.workflowPath,
      },
      row.shortJobs,
      unusedMs,
      (unusedMs / 60_000) * perMinute,
      ref,
    );
  }
  breakdown.addTo(rows);
  waits.addTo(rows);
  return pullRequests;
}

// queue-waits rows per day, repo and runs-on labels, with the runner they went to: the machine
// when every one of them ran on the same machine, or else the labels' environment.
class DayWaits {
  #groups = new Map<
    string,
    {
      key: RowKey;
      labels: string[];
      group: string | null;
      machines: Set<string | null>;
      jobs: number;
      ms: number;
    }
  >();

  add(
    where: { day: number; repositoryId: number; repository: string },
    row: {
      labels: string[];
      runnerGroupName: string | null;
      machineId: string | null;
      waitedJobs: number;
      waitedMs: number;
    },
  ) {
    const subject = runnerSubject(row.labels);
    const id = `${where.day}:${where.repositoryId}:${subject}`;
    const group = this.#groups.get(id) ?? {
      key: { ...where, signal: "queue-waits", subject },
      labels: row.labels,
      group: row.runnerGroupName,
      machines: new Set(),
      jobs: 0,
      ms: 0,
    };
    group.machines.add(row.machineId);
    group.jobs += Number(row.waitedJobs);
    group.ms += Number(row.waitedMs);
    this.#groups.set(id, group);
  }

  addTo(rows: Sink) {
    for (const { key, labels, group, machines, jobs, ms } of this.#groups.values()) {
      const machine = machines.size === 1 ? [...machines][0]! : null;
      rows.add({ ...key, runnerKey: environmentFor(labels, group, machine).key }, jobs, ms, 0);
    }
  }
}

type DaySums = { runs: number; runMs: number; cost: number };

// The Breakdown's rows for each day: logins, branches and triggers for the whole installation
// (repositoryId 0), and workflows and folders per repo; the repository view sums the workflows. A
// pull request run counts in full under each folder it changed, and a run without read files under
// none. Each day and view keeps its MAX_DAY_VALUES values with the most time; the rest, jobs whose
// run we never saw and pull requests with too many files to list share the empty subject.
class DayBreakdown {
  #groups = new Map<string, { key: Omit<RowKey, "subject">; values: Map<string, Value> }>();

  add(
    where: { day: number; repositoryId: number; repository: string },
    job: {
      workflow: string | null;
      workflowPath: string | null;
      areas: string[] | null;
    } & Record<"person" | "branch" | "trigger", string | null>,
    sums: DaySums,
  ) {
    for (const by of SIGNAL_BREAKDOWNS) {
      const perRepo = by === "workflow" || by === "path";
      const key = perRepo
        ? { ...where, signal: `by-${by}` }
        : { day: where.day, repositoryId: 0, repository: "", signal: `by-${by}` };
      const id = `${key.day}:${key.signal}:${key.repositoryId}`;
      const group = this.#groups.get(id) ?? { key, values: new Map<string, Value>() };
      this.#groups.set(id, group);
      for (const subject of subjectsOf(by, job)) {
        const value = group.values.get(subject) ?? { path: null, runs: 0, runMs: 0, cost: 0 };
        group.values.set(subject, value);
        if (by === "workflow") value.path ??= job.workflowPath;
        value.runs += sums.runs;
        value.runMs += sums.runMs;
        value.cost += sums.cost;
      }
    }
  }

  addTo(rows: Sink) {
    for (const { key, values } of this.#groups.values()) {
      const ranked = [...values].sort(([, a], [, b]) => b.runMs - a.runMs);
      ranked.forEach(([subject, value], index) => {
        const kept = subject !== "" && index < MAX_DAY_VALUES;
        rows.add(
          { ...key, subject: kept ? subject : "", workflowPath: kept ? value.path : null },
          value.runs,
          value.runMs,
          value.cost,
        );
      });
    }
  }
}

type Value = DaySums & { path: string | null };

// The Breakdown values a job counts under in one view: every folder its pull request changed in
// the path view (none without read files, the rest's empty subject without listed ones).
function subjectsOf(
  by: (typeof SIGNAL_BREAKDOWNS)[number],
  job: { areas: string[] | null } & Record<
    "person" | "workflow" | "branch" | "trigger",
    string | null
  >,
) {
  if (by !== "path") return [job[by] ?? ""];
  if (!job.areas) return [];
  return job.areas.length ? job.areas : [""];
}

// The same workflow, matched by id once runs carry one and by name before that.
const SAME_WORKFLOW = (a: string, b: string) =>
  sql.raw(`${b}.workflow_id is not distinct from ${a}.workflow_id
    and ${b}.workflow_name is not distinct from ${a}.workflow_name`);

// A counted job's filter (RAN_ON_RUNNER), for the raw queries below.
const COUNTED_JOB = sql.raw(
  "j.started_at is not null and j.runner_name is not null and coalesce(j.conclusion, '') <> 'skipped'",
);

// The columns addRunJobs reads, from a run `o` and its job `j`.
const RUN_JOB_COLUMNS = sql.raw(`o.repository_id as "repositoryId",
  o.repository_full_name as repository, o.workflow_name as workflow, o.workflow_path as path,
  o.id as "runId", o.run_attempt as "runAttempt", j.id as "jobId", cast(j.labels as text) as labels,
  j.runner_group_name as "runnerGroupName", j.completed_at as "completedAt"`);

// How long a job `j` ran.
const RAN_MS = sql.raw(
  "case when j.completed_at < j.started_at then 0 else j.completed_at - j.started_at end",
);

// The columns of a job `j` that the signals about one job read.
const JOB_COLUMNS = sql`j.repository_id as "repositoryId", j.repository_full_name as repository,
  j.workflow_name as workflow, j.name as job, j.run_id as "runId", j.run_attempt as "runAttempt",
  j.id as "jobId", cast(j.labels as text) as labels, j.runner_group_name as "runnerGroupName",
  ${RAN_MS} as "runMs"`;

type RunJobRow = {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  path: string | null;
  runId: number;
  runAttempt: number;
  jobId: number;
  labels: string;
  runnerGroupName: string | null;
  completedAt: number;
  runMs: number;
};

// Runs on a branch other than the default that GitHub didn't cancel though a newer run of the same
// workflow started on that branch before they finished. The time is each job's part after the
// newer run started: what a concurrency group with cancel-in-progress would have saved.
async function addSupersededRuns(scope: Scope) {
  const { source, installationId, since, filter } = scope;
  const found = await source.all<RunJobRow>(sql`
    with older as materialized (
      select o.*, (
        select min(n.run_started_at) from workflow_run n
        where n.repository_id = o.repository_id and n.head_branch = o.head_branch
          and ${SAME_WORKFLOW("o", "n")} and n.id != o.id and n.run_started_at > o.run_started_at
      ) as newer_at
      from workflow_run o
      where o.installation_id = ${installationId} and o.github_updated_at >= ${since}
        and o.status = 'completed' and coalesce(o.conclusion, '') != 'cancelled'
        and o.event in ('push', 'pull_request') and o.run_started_at is not null
        and o.head_branch != coalesce(o.default_branch, 'main') and ${matching(filter, "o")}
    )
    select ${RUN_JOB_COLUMNS}, j.completed_at
        - case when o.newer_at > j.started_at then o.newer_at else j.started_at end as "runMs"
    from older o
    join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt
    where o.newer_at is not null and j.completed_at > o.newer_at and ${jobInRange(scope)}
      and ${COUNTED_JOB}`);
  addRunJobs(scope, "no-concurrency", found, false);
}

// Push runs whose commit also ran the same workflow from a pull request. The push run is the
// extra one, so its jobs are the time and cost; the count is commits.
async function addSameCommitRuns(scope: Scope) {
  const { source, installationId, since, filter } = scope;
  // Materialize the matches so Postgres checks the SHA once per push before joining its jobs.
  // Keep SELECT first so the Postgres adapter sends the statement as a read.
  const found = await source.all<RunJobRow>(sql`
    select ${RUN_JOB_COLUMNS}, ${RAN_MS} as "runMs"
    from (
      with pushes as materialized (
        select o.id, o.run_attempt, o.repository_id, o.repository_full_name,
          o.workflow_name, o.workflow_path
        from workflow_run o
        where o.installation_id = ${installationId} and o.github_updated_at >= ${since}
          and o.event = 'push' and o.run_attempt = 1 and ${matching(filter, "o")}
          and exists (
            select 1 from workflow_run q
            where q.repository_id = o.repository_id and q.head_sha = o.head_sha
              and q.event = 'pull_request' and ${SAME_WORKFLOW("o", "q")}
          )
      )
      select * from pushes
    ) o
    join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt
    where ${jobInRange(scope)} and ${COUNTED_JOB}`);
  addRunJobs(scope, "same-commit", found, true);
}

// First attempts of push and pull_request runs in the window that match the filter, for the
// complexity signals.
const FIRST_RUNS = ({
  installationId,
  since,
  filter,
}: Scope) => sql`o.installation_id = ${installationId}
  and o.github_updated_at >= ${since} and o.event in ('push', 'pull_request')
  and o.run_attempt = 1 and ${matching(filter, "o")}`;

// Pull requests one query lists: D1 takes at most 100 KB of SQL.
const LISTED_PULL_REQUESTS = 2_000;

// Runs for pull requests that only changed docs (src/checks/pull-request-paths.ts). A run whose files we
// haven't read counts when its commit or pull request title starts with docs: or docs(scope):, the
// Conventional Commits type for documentation. Workflows with "doc" in their name are left out,
// since building docs is their job.
async function addDocsRuns(scope: Scope, pullRequests?: PullRequests) {
  const { source } = scope;
  pullRequests ??= await firstRunPullRequests(scope);
  const jobsWhere = (matches: SQL) =>
    source.all<RunJobRow & { pullRequestNumber: number | null }>(sql`
      select ${RUN_JOB_COLUMNS}, ${RAN_MS} as "runMs",
        o.pull_request_number as "pullRequestNumber"
      from workflow_run o
      join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt
      where ${FIRST_RUNS(scope)} and ${jobInRange(scope)} and ${COUNTED_JOB}
        and lower(coalesce(o.workflow_name, '')) not like '%doc%' and (${matches})`);
  const titled = await jobsWhere(
    sql`lower(o.display_title) like 'docs:%' or lower(o.display_title) like 'docs(%'`,
  );
  const found = titled.filter((job) => !pullRequests.has(pullRequestKey(job)));
  const docs = [...pullRequests.values()].filter(({ docsOnly }) => docsOnly);
  for (let at = 0; at < docs.length; at += LISTED_PULL_REQUESTS) {
    // Numbers from the database, written out since D1 takes at most 100 values.
    const listed = docs
      .slice(at, at + LISTED_PULL_REQUESTS)
      .map((each) => `(${Number(each.repositoryId)}, ${Number(each.pullRequestNumber)})`)
      .join(", ");
    const jobs = await jobsWhere(
      sql`(o.repository_id, o.pull_request_number) in (values ${sql.raw(listed)})`,
    );
    for (const job of jobs) found.push(job);
  }
  addRunJobs(scope, "docs-changes", found, true);
}

// The pull requests of the scope's first runs, for a list of docs runs alone.
async function firstRunPullRequests(scope: Scope) {
  const refs = await scope.source.all<PullRequestRef>(sql`
    select distinct o.repository_id as "repositoryId", o.pull_request_number as "pullRequestNumber"
    from workflow_run o where ${FIRST_RUNS(scope)} and o.pull_request_number is not null`);
  return readPullRequests(scope, refs);
}

// Runs on a branch other than the default that started FANOUT_JOBS jobs or more, usually a full
// matrix. All their jobs count, since a smaller matrix before merge is what would save time.
async function addWideRuns(scope: Scope) {
  const { source } = scope;
  const found = await source.all<RunJobRow>(sql`
    with wide as materialized (
      select o.id, o.run_attempt from workflow_run o
      join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt
      where ${FIRST_RUNS(scope)} and ${COUNTED_JOB}
        and o.head_branch != coalesce(o.default_branch, 'main')
      group by o.id, o.run_attempt having count(*) >= ${FANOUT_JOBS}
    )
    select ${RUN_JOB_COLUMNS}, ${RAN_MS} as "runMs"
    from wide w
    join workflow_run o on o.id = w.id and o.run_attempt = w.run_attempt
    join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt
    where ${jobInRange(scope)} and ${COUNTED_JOB}`);
  addRunJobs(scope, "wide-fanout", found, true);
}

// Adds run-level signal jobs, counting each run once per day and workflow. `billed`: the jobs'
// whole time was billed, rounded up per job as its provider bills; otherwise only part of it is the
// signal's.
function addRunJobs(scope: Scope, signal: SignalId, found: RunJobRow[], billed: boolean) {
  const counted = new Set<string>();
  for (const job of found) {
    const at = utcDay(job.completedAt);
    const labels = JSON.parse(job.labels) as string[];
    const perMinute = rate(scope, labels, job.runnerGroupName, job.repositoryId, at);
    const subject = job.workflow ?? "Workflow";
    const key = `${at}:${job.repositoryId}:${subject}:${job.runId}`;
    const first = !counted.has(key);
    counted.add(key);
    const minutes = billed
      ? jobBilledMinutes(labels, job.runnerGroupName, job.runMs)
      : job.runMs / 60_000;
    scope.rows.add(
      {
        day: at,
        signal,
        repositoryId: job.repositoryId,
        repository: job.repository,
        subject,
        workflowPath: job.path,
      },
      first ? 1 : 0,
      job.runMs,
      minutes * perMinute,
      { runId: job.runId, runAttempt: job.runAttempt, jobId: null },
    );
  }
}

// A job's runs-on labels as people wrote them: a routed job's rr-<route> label is left out.
const ROUTED_SUBJECT = "Routed jobs";

function runnerSubject(labels: string[]) {
  const written = labels.filter((label) => routeIdFromLabels([label]) === null);
  return written.length ? written.join(", ") : ROUTED_SUBJECT;
}

/** Signals whose subject is a job's runs-on labels (runnerSubject). */
const RUNNER_SIGNALS = new Set<SignalId>(["queue-waits", "runner-failures"]);

/** A runner subject's labels again, or null for jobs that carried only RelayRunner's own. */
function subjectLabels(subject: string) {
  return subject === ROUTED_SUBJECT ? null : subject.split(", ");
}

/**
 * Names the runner behind rows of jobs RelayRunner routed to a runner added from GitHub, which
 * asked for the label it added (`rr-runner-<hex>`), and drops that label from the row's own.
 */
async function nameAddedRunners(db: Db, workspaceId: string, report: SignalsReport) {
  const routed = report.signals.flatMap((signal) =>
    signal.rows.flatMap((row) => {
      const label = row.labels && routingLabelFromLabels(row.labels);
      return label ? [{ row, label }] : [];
    }),
  );
  if (routed.length === 0) return report;
  const machines = await db
    .select({ name: schema.machine.name, routingLabel: schema.machine.routingLabel })
    .from(schema.machine)
    .where(
      and(
        eq(schema.machine.workspaceId, workspaceId),
        inArray(schema.machine.routingLabel, [...new Set(routed.map(({ label }) => label))]),
      ),
    );
  const names = new Map(machines.map((machine) => [machine.routingLabel, machine.name]));
  for (const { row, label } of routed) {
    const name = names.get(label);
    if (!name) continue;
    row.runnerName = name;
    const own = row.labels!.filter((each) => each.toLowerCase() !== label);
    row.labels = own.length ? own : null;
  }
  return report;
}

// A job signal's subject: "workflow › job".
function jobSubject(workflow: string | null, job: string) {
  return `${workflow ?? "Workflow"} › ${job}`;
}

// A job and its workflow, as the job signals read them.
type JobRow = {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  job: string;
  path: string | null;
  runId: number;
  runAttempt: number;
  jobId: number;
};

// Adds one job to a job signal's row for its repo and "workflow › job".
function addJob(
  scope: Scope,
  signal: SignalId,
  at: number,
  job: JobRow,
  runMs: number,
  cost: number,
) {
  scope.rows.add(
    {
      day: at,
      signal,
      repositoryId: job.repositoryId,
      repository: job.repository,
      subject: jobSubject(job.workflow, job.job),
      workflowPath: job.path,
    },
    1,
    runMs,
    cost,
    { runId: job.runId, runAttempt: job.runAttempt, jobId: job.jobId },
  );
}

type SlowestJobRow = JobRow & { completedAt: number; aloneMs: number };

// Per run attempt, the job that finished last though it started before the next-to-last one
// finished: the slow branch of jobs that ran side by side. The time is how long the run kept
// going on that job alone. Jobs that wait for others (needs:) start after them, so they're left
// out; so are picks, which finish first.
async function addSlowestJobs(scope: Scope) {
  const { source, installationId, since, filter } = scope;
  const found = await source.all<SlowestJobRow>(sql`
    with ranked as (
      select ${timing.repositoryId} as "repositoryId", ${timing.repositoryFullName} as repository,
        ${timing.workflowName} as workflow, ${timing.name} as job, ${timing.id} as "jobId",
        ${timing.runId} as "runId",
        ${timing.runAttempt} as "runAttempt", ${timing.startedAt} as "startedAt",
        ${timing.completedAt} as "completedAt",
        row_number() over latest as "rank", lead(${timing.completedAt}) over latest as "nextAt"
      from ${timing}
      where ${timing.installationId} = ${installationId} and ${timing.completedAt} >= ${since}
        and ${RAN_ON_RUNNER} and not ${PICK}
      window latest as (
        partition by ${timing.runId}, ${timing.runAttempt} order by ${timing.completedAt} desc
      )
    )
    select k."repositoryId", k.repository, k.workflow, k.job, r.workflow_path as path, k."runId",
      k."runAttempt", k."jobId", k."completedAt", k."completedAt" - k."nextAt" as "aloneMs"
    from ranked k
    left join workflow_run r on r.id = k."runId" and r.run_attempt = k."runAttempt"
      and r.installation_id = ${installationId}
    where k."rank" = 1 and k."startedAt" < k."nextAt"
      ${scope.until === undefined ? sql`` : sql`and k."completedAt" < ${scope.until}`}
      and k."completedAt" - k."nextAt" >= ${SLOWEST_JOB_MS}
      and ${matching(filter, "r")}`);
  for (const job of found)
    addJob(scope, "slowest-job", utcDay(job.completedAt), job, job.aloneMs, 0);
}

// Finished jobs and their stored steps (job_timing.steps), for the step signals: serial-setup
// and service-waits. Jobs that already ran steps at the same time are left out of both.
async function addStepJobs(scope: Scope) {
  const { source, installationId, filter, savedSteps } = scope;
  const found = await source.all<
    JobRow & {
      labels: string;
      runnerGroupName: string | null;
      completedAt: number;
      runMs: number;
      stepKey?: string;
      steps: string | null;
    }
  >(sql`
    select ${JOB_COLUMNS}, r.workflow_path as path, j.completed_at as "completedAt",
      ${savedSteps?.columns ?? sql`cast(j.steps as text) as steps`}
    from job_timing j
    left join workflow_run r on r.id = j.run_id and r.run_attempt = j.run_attempt
      and r.installation_id = j.installation_id
    where j.installation_id = ${installationId} and ${jobInRange(scope)}
      and j.steps is not null and ${COUNTED_JOB} and ${matching(filter, "r")}
      ${savedSteps?.exclude ?? sql``}`);
  for (const job of found) {
    const at = utcDay(job.completedAt);
    const cached = job.stepKey ? savedSteps?.hits.get(job.stepKey) : undefined;
    // Only a key in hits comes back without steps.
    const signals = cached ?? stepSignals(JSON.parse(job.steps!) as StepTime[], job.runMs);
    if (!cached && job.stepKey) savedSteps?.remember(at, job.stepKey, signals);
    if (!signals.length) continue;
    const labels = JSON.parse(job.labels) as string[];
    const perMinute = rate(scope, labels, job.runnerGroupName, job.repositoryId, at);
    for (const [signal, seconds] of signals)
      addJob(scope, signal, at, job, seconds * 1000, (seconds / 60) * perMinute);
  }
}

// Setup that one job can run at once: package installs, system packages and image pulls rarely
// need each other. Tools (setup-node), caches and browsers usually come before or after packages,
// so they're left out, and so are service containers GitHub starts itself.
const PARALLEL_SETUP = new Set<Part>(["packages", "system", "images"]);

/**
 * The step signals one job's stored steps show, each with the seconds it could save. A job whose
 * steps ran at the same time shows none: it already uses `background` or `parallel`. Older rows
 * don't mark those steps, so steps adding up to more than the job took count as that too.
 * Bump VERSION in saved-step-signals.ts when changing these rules.
 */
export function stepSignals(steps: StepTime[], jobMs: number): [SignalId, number][] {
  const total = steps.reduce((sum, [, seconds]) => sum + seconds, 0);
  if (steps.some(([, , together]) => together) || total * 1000 > jobMs + 5_000) return [];
  const found: [SignalId, number][] = [];
  // The longest step of each part, since two package steps usually need each other.
  const longest = new Map<Part, number>();
  let waited = 0;
  for (const [name, seconds] of steps) {
    if (SERVICE_WAIT.test(name)) waited += seconds;
    if (seconds < SERIAL_SETUP_SECONDS || SERVICE_CONTAINERS.test(name)) continue;
    const part = partOf(name);
    if (PARALLEL_SETUP.has(part)) longest.set(part, Math.max(longest.get(part) ?? 0, seconds));
  }
  if (longest.size > 1) {
    const times = [...longest.values()];
    found.push(["serial-setup", times.reduce((sum, each) => sum + each, 0) - Math.max(...times)]);
  }
  if (waited >= SERVICE_WAIT_SECONDS) found.push(["service-waits", waited]);
  return found;
}

// Jobs that failed (or timed out) in a step and passed on the run's next attempt, whether someone
// re-ran them or automatic retries did. Jobs their runner failed before any step are
// runner-failures instead. The time and cost are the failed attempt's, counted on the day the
// passing attempt finished, since only then is the job known to be flaky. That day is also what
// keeps a rollup inside the days it replaces. Starts from the window's re-run attempts, so only
// those runs' jobs are read (job_timing_run_idx).
async function addFlakyJobs(scope: Scope) {
  const { source, installationId, since, filter } = scope;
  const found = await source.all<
    JobRow & { labels: string; runnerGroupName: string | null; passedAt: number; runMs: number }
  >(sql`
    select ${JOB_COLUMNS}, o.workflow_path as path, p.completed_at as "passedAt"
    from workflow_run o
    join job_timing p on p.run_id = o.id and p.run_attempt = o.run_attempt
      and p.conclusion = 'success' and ${jobInRange(scope, sql`p.completed_at`)}
    join job_timing j on j.run_id = o.id and j.run_attempt = o.run_attempt - 1 and j.name = p.name
      and j.conclusion in ('failure', 'timed_out') and coalesce(j.ran_steps, true)
    where o.installation_id = ${installationId} and o.github_updated_at >= ${since}
      and o.run_attempt > 1 and ${COUNTED_JOB} and ${matching(filter, "o")}`);
  for (const job of found) {
    const at = utcDay(job.passedAt);
    const labels = JSON.parse(job.labels) as string[];
    const perMinute = rate(scope, labels, job.runnerGroupName, job.repositoryId, at);
    const billed = jobBilledMinutes(labels, job.runnerGroupName, job.runMs);
    addJob(scope, "flaky-jobs", at, job, job.runMs, billed * perMinute);
  }
}

// A signal_day row as it goes into the insert, less the installation.
type InsertRow = Omit<typeof day.$inferInsert, "installationId" | "day"> & { day: number };

// A signal_day row's key, as text.
const rowId = (row: Pick<InsertRow, "day" | "signal" | "repositoryId" | "subject">) =>
  `${row.day}:${row.signal}:${row.repositoryId}:${row.subject}`;

type RowKey = Pick<InsertRow, "day" | "signal" | "repositoryId" | "subject"> & {
  repository: string;
  workflowPath?: string | null;
  runnerKey?: string | null;
};

/** A run attempt behind a signal row, and the job in it when the signal is about one job. */
type RunRef = { runId: number; runAttempt: number; jobId: number | null };

// Where the queries above add what they find: day rows, or one row's runs (signalRuns).
interface Sink {
  add(key: RowKey, count: number, runMs: number, cost: number, run?: RunRef): void;
}

// One installation's signal_day rows being summed, by their primary key. `wholeRange` sums each
// key's days into one row, for a filtered page, and leaves out days from `until` on.
class Rows implements Sink {
  #rows = new Map<string, InsertRow>();
  #wholeRange: boolean;
  #until: number;

  constructor({ wholeRange = false, until = Infinity } = {}) {
    this.#wholeRange = wholeRange;
    this.#until = until;
  }

  add(key: RowKey, count: number, runMs: number, cost: number) {
    if (key.day >= this.#until) return;
    const day = this.#wholeRange ? 0 : key.day;
    const id = rowId({ ...key, day });
    const row = this.#rows.get(id) ?? {
      day: key.day,
      signal: key.signal,
      repositoryId: key.repositoryId,
      repositoryFullName: key.repository,
      subject: key.subject,
      workflowPath: key.workflowPath ?? null,
      runnerKey: key.runnerKey ?? null,
      count: 0,
      runMs: 0,
      cost: 0,
    };
    row.count += Number(count);
    row.runMs += Math.round(Number(runMs));
    row.cost += cost;
    this.#rows.set(id, row);
  }

  values() {
    return [...this.#rows.values()].map((row) => ({ ...row, cost: cents(row.cost) }));
  }
}

/**
 * The workspace's signals over a range of whole UTC days (the last 30 by default). A signal shows
 * when it covers at least MIN_MINUTES and MIN_SHARE of every job's minutes. With `breakdown` false,
 * the Breakdown's rows aren't read at all. A `filter` narrows everything to its runs, worked out
 * from single jobs over at most the last LIVE_DAYS, and adds the filter's trend.
 */
export async function signalsReport(
  db: Db,
  workspace: { id: string; installationId: number | null },
  range?: DayRange,
  { breakdown = true, filter = {}, now = Date.now(), source }: ReportOptions = {},
): Promise<SignalsReport> {
  const filtered = isFiltered(filter);
  range ??= lastUtcDays(30, now);
  if (filtered) range = atMost(range, LIVE_DAYS, now);
  const days = dayCount(range);
  const { installationId } = workspace;
  if (installationId === null)
    return { ...summarize([], days, breakdown), ...(filtered && { trend: null }) };
  if (!filtered) {
    const found = await dayRows(db, installationId, range, breakdown);
    return nameAddedRunners(db, workspace.id, summarize(found, days, breakdown));
  }
  const rows = new Rows({ wholeRange: true, until: range.end });
  const since = range.start;
  const [prices, trend] = await Promise.all([
    pricing(db, installationId, now),
    filterTrend(db, installationId, filter, range),
  ]);
  source ??= d1Source(db, installationId);
  await addAll({ db, source, ...prices, rows, installationId, since, until: range.end, filter });
  const found = rows.values().map((row) => ({
    ...row,
    repository: row.repositoryFullName,
    workflowPath: row.workflowPath ?? null,
    runnerKey: row.runnerKey ?? null,
  }));
  return {
    ...(await nameAddedRunners(db, workspace.id, summarize(found, days, breakdown))),
    trend,
  };
}

type ReportOptions = {
  breakdown?: boolean;
  filter?: SignalFilter;
  now?: number;
  /** Where a filtered page reads single jobs and runs from: D1 when there is none. */
  source?: JobSource;
};

export const isFiltered = (filter: SignalFilter) => Object.values(filter).some(Boolean);

// One signal, total or Breakdown value summed over the range: a repo and subject's day rows.
type FoundRow = {
  signal: string;
  repository: string;
  subject: string;
  workflowPath: string | null;
  runnerKey: string | null;
  count: number;
  runMs: number;
  cost: number;
};

// The range's signal_day rows, summed per signal, repo and subject.
function dayRows(
  db: Db,
  installationId: number,
  { start, end }: DayRange,
  breakdown: boolean,
): Promise<FoundRow[]> {
  return db
    .select({
      signal: day.signal,
      repository: sql<string>`max(${day.repositoryFullName})`,
      subject: day.subject,
      workflowPath: sql<string | null>`max(${day.workflowPath})`,
      runnerKey: sql<string | null>`max(${day.runnerKey})`,
      count: sql<number>`sum(${day.count})`,
      runMs: sql<number>`sum(${day.runMs})`,
      cost: sql<number>`sum(${day.cost})`,
    })
    .from(day)
    .where(
      and(
        eq(day.installationId, installationId),
        gte(day.day, new Date(start)),
        lt(day.day, new Date(end)),
        breakdown ? undefined : notLike(day.signal, "by-%"),
      ),
    )
    .groupBy(day.signal, day.repositoryId, day.subject);
}

function summarize(found: FoundRow[], days: number, breakdown: boolean): SignalsReport {
  const totals = { jobs: 0, minutes: 0, cost: 0 };
  const bySignal = new Map<SignalId, Signal>();
  const breakdowns = new Breakdowns();
  for (const row of found) {
    const minutes = Number(row.runMs) / 60_000;
    const cost = Number(row.cost);
    if (row.signal === TOTAL) {
      totals.jobs += Number(row.count);
      totals.minutes += minutes;
      totals.cost += cost;
      continue;
    }
    const by = SIGNAL_BREAKDOWNS.find((view) => row.signal === `by-${view}`);
    if (by) {
      if (breakdown) breakdowns.add(by, row, { runs: Number(row.count), minutes, cost });
      continue;
    }
    if (!(row.signal in SIGNALS)) continue;
    const id = row.signal as SignalId;
    const signal = bySignal.get(id) ?? {
      id,
      area: SIGNALS[id],
      count: 0,
      minutes: 0,
      cost: 0,
      rows: [],
    };
    signal.count += Number(row.count);
    signal.minutes += minutes;
    signal.cost += cost;
    signal.rows.push({
      repository: row.repository,
      subject: row.subject,
      workflowPath: row.workflowPath,
      runnerKey: row.runnerKey,
      labels: RUNNER_SIGNALS.has(id) ? subjectLabels(row.subject) : null,
      runnerName: null,
      count: Number(row.count),
      minutes,
      cost,
    });
    bySignal.set(id, signal);
  }

  const floor = Math.max(MIN_MINUTES, totals.minutes * MIN_SHARE);
  const signals = [...bySignal.values()]
    .filter((signal) => signal.minutes >= floor)
    .map((signal) => ({
      ...rounded(signal),
      rows: signal.rows
        .filter((row) => row.minutes >= MIN_ROW_MINUTES)
        .sort((a, b) => b.minutes - a.minutes)
        .slice(0, MAX_ROWS)
        .map(rounded),
    }))
    .sort((a, b) => b.minutes - a.minutes);
  return {
    days,
    totals: rounded(totals),
    signals,
    ...(breakdown && { breakdown: breakdowns.report() }),
  };
}

// The Breakdown's day rows that hold a filter's jobs: a person, branch or trigger, a repo's
// workflows (one of them, with a workflow) or one of its folders. Null for a filter on more than
// that, since each view's rows are kept apart.
function trendRows(filter: SignalFilter) {
  const { repository, workflow, path, ...rest } = filter;
  const others = Object.entries(rest).filter(([, value]) => value);
  if (repository || workflow || path) {
    if (others.length || (workflow && path)) return null;
    const subject = path ?? workflow;
    return and(
      eq(day.signal, path ? "by-path" : "by-workflow"),
      repository ? eq(day.repositoryFullName, repository) : undefined,
      subject ? eq(day.subject, subject) : undefined,
    );
  }
  if (others.length !== 1) return null;
  const [by, value] = others[0]!;
  return and(eq(day.signal, `by-${by}`), eq(day.subject, value!));
}

// The filter's minutes per day over the range and as many days from its prior start, from the
// hourly rollup so the range before can reach past single jobs. A day that kept the filter's value
// among the rest (MAX_DAY_VALUES) counts low.
async function filterTrend(
  db: Db,
  installationId: number,
  filter: SignalFilter,
  range: DayRange,
): Promise<SignalTrend | null> {
  const rows = trendRows(filter);
  if (!rows) return null;
  const { start, end, priorStart: before } = range;
  const days = dayCount(range);
  const [found, [rolledUpBefore]] = await Promise.all([
    db
      .select({ day: day.day, runMs: sql<number>`sum(${day.runMs})` })
      .from(day)
      .where(
        and(
          eq(day.installationId, installationId),
          gte(day.day, new Date(before)),
          lt(day.day, new Date(end)),
          rows,
        ),
      )
      .groupBy(day.day),
    // Whether any day before the range was rolled up, so an empty one there means no jobs.
    db
      .select({ one: sql`1` })
      .from(day)
      .where(and(eq(day.installationId, installationId), lt(day.day, new Date(start))))
      .limit(1),
  ]);
  const minutes = Array<number>(days).fill(0);
  const previous = Array<number>(days).fill(0);
  for (const row of found) {
    const at = row.day.getTime();
    const series = at < start ? previous : minutes;
    const index = Math.round((at < start ? at - before : at - start) / DAY_MS);
    if (index >= 0 && index < days) series[index] = Math.round(Number(row.runMs) / 60_000);
  }
  return { minutes, previous: rolledUpBefore ? previous : null };
}

// Runs a signal row lists.
const MAX_RUNS = 50;

// Which queries find each signal, for signalRuns.
const FINDERS: Record<SignalId, (scope: Scope) => Promise<unknown>> = {
  "no-concurrency": addSupersededRuns,
  "same-commit": addSameCommitRuns,
  "short-jobs": addJobs,
  "queue-waits": addJobs,
  "runner-failures": addJobs,
  "slowest-job": addSlowestJobs,
  "serial-setup": addStepJobs,
  "service-waits": addStepJobs,
  "flaky-jobs": addFlakyJobs,
  "docs-changes": addDocsRuns,
  "wide-fanout": addWideRuns,
};

/**
 * The runs behind one signal row (a repo and subject) over a range (at most the last LIVE_DAYS),
 * within the page's filter: the same queries the rollup runs, kept to that row.
 */
export async function signalRuns(
  db: Db,
  installationId: number | null,
  row: SignalRowRef,
  range: DayRange,
  { filter = {}, now = Date.now(), source }: Omit<ReportOptions, "breakdown"> = {},
): Promise<SignalRunsReport> {
  range = atMost(range, LIVE_DAYS, now);
  const days = dayCount(range);
  if (installationId === null) return { days, runs: [], total: 0 };
  source ??= d1Source(db, installationId);
  const hits = new RunHits(row, range.end);
  await FINDERS[row.signal]({
    db,
    source,
    ...(await pricing(db, installationId, now)),
    rows: hits,
    installationId,
    since: range.start,
    until: range.end,
    // Narrowed to the row's repo: run signals by its runs, job signals by their jobs.
    filter: FINDERS[row.signal] === addJobs ? filter : { ...filter, repository: row.repository },
    perJob: row.repository,
  });
  const all = hits.runs();
  const listed = all.slice(0, MAX_RUNS);
  const ids = listed.map((hit) => sql`${hit.runId}`);
  const found = listed.length
    ? await selectRows(
        source,
        getTableColumns(run),
        sql`from ${run} where ${run.installationId} = ${installationId}
          and ${run.id} in (${sql.join(ids, sql`, `)})`,
      )
    : [];
  const byAttempt = new Map(found.map((each) => [`${each.id}:${each.runAttempt}`, each]));
  const runs = listed.map((hit): SignalRun => {
    const seen = byAttempt.get(`${hit.runId}:${hit.runAttempt}`);
    return {
      repositoryId: hit.repositoryId,
      repository: row.repository,
      runId: hit.runId,
      runAttempt: hit.runAttempt,
      jobId: hit.jobId,
      workflow: seen?.workflowName ?? null,
      title: seen?.displayTitle ?? null,
      event: seen?.event ?? null,
      branch: seen?.headBranch ?? null,
      sha: seen?.headSha ?? null,
      actor: seen ? personOf(seen) : null,
      conclusion: seen?.conclusion ?? null,
      startedAt: seen?.runStartedAt?.getTime() ?? null,
      runMs: Math.round(hit.runMs),
      cost: cents(hit.cost),
    };
  });
  return { days, runs, total: all.length };
}

type RunHit = RunRef & { repositoryId: number; runMs: number; cost: number };

// The run attempts behind one signal row, as the queries add them, before the day `until`.
class RunHits implements Sink {
  #runs = new Map<string, RunHit>();
  #row: SignalRowRef;
  #until: number;

  constructor(row: SignalRowRef, until: number) {
    this.#row = row;
    this.#until = until;
  }

  add(key: RowKey, _count: number, runMs: number, cost: number, ref?: RunRef) {
    const { signal, repository, subject } = this.#row;
    if (
      !ref ||
      key.day >= this.#until ||
      key.signal !== signal ||
      key.repository !== repository ||
      key.subject !== subject
    )
      return;
    const id = `${ref.runId}:${ref.runAttempt}`;
    const hit = this.#runs.get(id) ?? {
      ...ref,
      repositoryId: key.repositoryId,
      runMs: 0,
      cost: 0,
    };
    // The run's first job, whichever order the database answers in.
    if (ref.jobId !== null) hit.jobId = Math.min(hit.jobId ?? ref.jobId, ref.jobId);
    hit.runMs += Number(runMs);
    hit.cost += cost;
    this.#runs.set(id, hit);
  }

  /** Newest first: GitHub's run ids only grow. */
  runs() {
    return [...this.#runs.values()].sort(
      (a, b) => b.runId - a.runId || b.runAttempt - a.runAttempt,
    );
  }
}

type BreakdownSums = { runs: number; minutes: number; cost: number };
type BreakdownName = Pick<SignalBreakdownRow, "name" | "repository" | "workflowPath">;

// The Breakdown's views summed from signal_day rows over the range. Logins, branches and triggers
// are stored for the whole installation; workflows and folders per repo, and the repository view
// sums the workflows. Empty names are the rest of a day's values, and go to `other`.
class Breakdowns {
  #views = new Map<SignalBreakdownBy, Map<string, SignalBreakdownRow>>(
    [...SIGNAL_BREAKDOWNS, "repository" as const].map((by) => [by, new Map()]),
  );

  add(
    by: (typeof SIGNAL_BREAKDOWNS)[number],
    row: { repository: string; subject: string; workflowPath: string | null },
    sums: BreakdownSums,
  ) {
    const name = row.subject;
    if (by !== "workflow" && by !== "path") {
      this.#sum(by, name, { name, repository: null, workflowPath: null }, sums);
      return;
    }
    const { repository, workflowPath } = row;
    this.#sum(by, `${repository}:${name}`, { name, repository, workflowPath }, sums);
    if (by === "path") return;
    this.#sum(
      "repository",
      repository,
      { name: repository, repository: null, workflowPath: null },
      sums,
    );
  }

  #sum(by: SignalBreakdownBy, id: string, name: BreakdownName, sums: BreakdownSums) {
    const view = this.#views.get(by)!;
    const found = view.get(id) ?? { ...name, runs: 0, minutes: 0, cost: 0 };
    found.workflowPath ??= name.workflowPath;
    found.runs += sums.runs;
    found.minutes += sums.minutes;
    found.cost += sums.cost;
    view.set(id, found);
  }

  report() {
    const entries = [...this.#views].map(([by, view]) => {
      const rows = [...view.values()].sort((a, b) => b.minutes - a.minutes);
      const named = rows.filter((row) => row.name !== "");
      const rest = [...named.slice(MAX_BREAKDOWN_ROWS), ...rows.filter((row) => row.name === "")];
      const other = rest.reduce(
        (sum, row) => ({
          runs: sum.runs + row.runs,
          minutes: sum.minutes + row.minutes,
          cost: sum.cost + row.cost,
        }),
        { runs: 0, minutes: 0, cost: 0 },
      );
      const breakdown: SignalBreakdown = {
        rows: named.slice(0, MAX_BREAKDOWN_ROWS).map(rounded),
        other: rest.length ? rounded(other) : null,
      };
      return [by, breakdown] as const;
    });
    return Object.fromEntries(entries) as Record<SignalBreakdownBy, SignalBreakdown>;
  }
}

// Minutes to the whole minute and USD to the cent, for the page.
function rounded<T extends { minutes: number; cost: number }>(sums: T): T {
  return { ...sums, minutes: Math.round(sums.minutes), cost: cents(sums.cost) };
}

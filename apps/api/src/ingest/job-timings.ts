import { copyToHistory } from "../history/copy-queue.ts";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, asc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import {
  type Environment,
  USAGE_COUNTERS,
  type UsageCounters,
  type UsageReport,
  type UsageRow,
} from "@relayrunner/api-types";
import { type PriceBook, providerOfEnvironment } from "@relayrunner/providers";
import { ranOnLabels } from "@relayrunner/providers/sandbox";
import { type Db, prepare, schema } from "../db/index.ts";
import { routedDayRollup } from "../reports/routed-jobs.ts";
import { purgeBefore } from "./purge.ts";
import { readJobsByDay } from "../reports/day-reads.ts";
import { d1Source, type JobSource } from "../reports/job-source.ts";
import {
  installationOf,
  rowRunners,
  settledJobDetail,
  settledJobRollup,
} from "../reports/job-rollup-read.ts";
import { repoPrivacy } from "../reports/repo-privacy.ts";
import { billedMinutesReader, roundedMinutes } from "../reports/billed-minutes.ts";
import {
  BILLED_MINUTES,
  countIf,
  DURATION_MS,
  LABELS_TEXT,
  windowWhere,
} from "../reports/job-sql.ts";
import { environmentFor, nameMachines } from "../reports/environments.ts";
import { jobPerMinute } from "../reports/minute-rates.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { RELAYRUNNER_LABEL, usesRelayRunner } from "../routing/labels.ts";
import { jobFilterSql } from "../reports/run-filters.ts";
import { hasRunFilters, type RunFilters } from "@relayrunner/api-types";
import {
  classRate,
  cents,
  GITHUB_HOSTED_GROUP,
  pricePeriods,
  rateFor,
  type RunnerClass,
  runnerClass,
  SHORT_JOB_SECONDS,
  tenths,
} from "../reports/runner-rates.ts";
import { type Window, windowDays } from "../reports/report-window.ts";
import { stepTimes } from "../reports/step-phases.ts";
import { jobAnnotations } from "../github/actions-api.ts";
import { appInstallationToken, type InstallationCredentials } from "../github/github-app.ts";
import { addProviderSpend } from "../providers/prices/provider-spend.ts";
import { estimateJobCost, FINAL_BASES } from "./job-cost.ts";
import { costDayRollup } from "./cost-days.ts";
import type { JobDetailRow } from "./job-detail.ts";
import { addHistogram, type Histogram, histogramCount, histogramTime } from "./job-histogram.ts";
import type { JobRollupRow } from "./job-rollup.ts";
import { markDirtyTimes, markJobsDirty, writeMarked } from "./job-rollup-dirty.ts";
import { hostedRunner } from "./runner-waits.ts";
import type { InstallationLookup } from "../github/installations.ts";
import { parseDate } from "./jobs.ts";
import { loadJobPriceBook, loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { archiveJobDay, type ArchiveStreams } from "./archive.ts";
import {
  DAY_MS,
  JOB_TIMING_RETENTION_DAYS,
  LIVE_DAYS,
  RAW_RETENTION_DAYS,
  utcDay,
} from "../time.ts";

type WorkflowJobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

const table = schema.jobTiming;
const daily = schema.jobTimingDaily;
const {
  aiUsageDay,
  jobCount,
  jobCountDay,
  jobCountHour,
  providerSpendMonth,
  pullRequestPaths,
  runnerWaitDay,
  signalDay,
} = schema;

/**
 * The runner added from GitHub (Runners page) that took a job, by the runner's name, so its jobs
 * show under it even when they asked for it by hand (`runs-on: self-hosted`) rather than through a
 * route. Runner names are unique in an org, and a repo-level runner only takes its own repo's jobs.
 */
function addedRunner(
  installationId: number,
  repositoryId: number,
  runnerName: string | null,
  runnerGroupName: string | null | undefined,
) {
  if (!runnerName || runnerGroupName === GITHUB_HOSTED_GROUP) return null;
  const m = schema.machine;
  return sql`(select ${m.id} from ${m} where ${m.installationId} = ${installationId}
    and ${m.source} = 'github' and ${m.name} = ${runnerName} and ${m.revokedAt} is null
    and (${m.githubRepositoryId} is null or ${m.githubRepositoryId} = ${repositoryId}) limit 1)`;
}

/**
 * Puts the jobs a runner ran before it was added from GitHub under it, matched by name like
 * addedRunner, so its history shows from the day it's added.
 */
export async function claimRunnerJobs(
  db: Db,
  machine: {
    id: string;
    installationId: number | null;
    name: string;
    githubRepositoryId: number | null;
  },
) {
  if (!machine.installationId) return;
  const jobs = and(
    eq(table.installationId, machine.installationId),
    eq(table.runnerName, machine.name),
    isNull(table.machineId),
    sql`coalesce(${table.runnerGroupName}, '') <> ${GITHUB_HOSTED_GROUP}`,
    machine.githubRepositoryId === null
      ? undefined
      : eq(table.repositoryId, machine.githubRepositoryId),
  )!;
  // The job rollup keys jobs by machine, so the days these jobs finished on are built again.
  const claimed = await writeMarked(
    db,
    markJobsDirty(db, machine.installationId, jobs),
    db.update(table).set({ machineId: machine.id }).where(jobs).returning({ id: table.id }),
  );
  copyToHistory({ jobTiming: claimed.map((job) => job.id) });
}

// The runner's annotation on a job that ran past its `timeout-minutes`.
const TIMEOUT_ANNOTATION = /exceeded the maximum execution time/i;

/**
 * The job message with `timed_out` for a job that hit its `timeout-minutes`. GitHub reports such a
 * job as cancelled, the same as a cancel by hand or by a concurrency group, and only the runner's
 * annotation tells them apart, so a cancelled job that a runner took reads its annotations. The
 * message comes back unchanged when it isn't one or GitHub can't be read.
 */
export async function withTimeout(
  env: InstallationCredentials,
  db: Db,
  message: WorkflowJobMessage,
  lookup: InstallationLookup,
): Promise<WorkflowJobMessage> {
  const { job, installationId } = message;
  if (message.action !== "completed" || job.conclusion !== "cancelled") return message;
  if (!job.runnerName || !installationId || !lookup.installation) return message;
  try {
    const token = await appInstallationToken(env, installationId);
    const annotations = await jobAnnotations(token, message.repository.fullName, job.id);
    if (!annotations.some((each) => TIMEOUT_ANNOTATION.test(each))) return message;
    return { ...message, job: { ...job, conclusion: "timed_out" } };
  } catch {
    return message;
  }
}

/**
 * Stores a job's timing, for every job in a connected repo, whoever's runner it asked for. Each
 * delivery carries the job's whole state, so `queued` writes the row, `in_progress` adds its runner
 * and start, and `completed` its finish and conclusion. A finished row never changes again, so an
 * unordered or redelivered webhook never rewinds it. Rows still going (no completedAt) are what the
 * Runs page shows while a run is live; every report reads finished rows only. Skipped when the
 * installation has no row yet.
 *
 * Returns the job's run time when this delivery is the one that recorded a job a runner ran
 * finishing (picks and skipped jobs left out), so the caller can log it once; otherwise null.
 */
export async function recordJobTiming(
  db: Db,
  message: WorkflowJobMessage,
  lookup: InstallationLookup,
): Promise<FinishedRun | null> {
  const { installationId, repository } = message;
  if (!installationId || !lookup.installation) return null;
  // A skipped job never ran, and every report leaves it out (job-sql.ts), so it gets no row. Most
  // never reach the queue (the ingress drops them). One seen while queued drops that open row, so
  // the Runs page doesn't show it as still going.
  if (message.job.conclusion === "skipped") {
    await db.delete(table).where(and(eq(table.id, message.job.id), isNull(table.completedAt)));
    copyToHistory({ jobTiming: [message.job.id] });
    return null;
  }
  const { job, completedAt, startedAt, values } = jobTimingValues(
    installationId,
    repository,
    message.job,
  );
  const createdAt = values.queuedAt;
  if (message.action === "queued") values.queuedAt = parseDate(message.receivedAt) ?? createdAt;
  // A finished job's cost estimate goes in the same write (src/ingest/job-cost.ts).
  const book = completedAt ? await loadJobPriceBook(db, lookup.workspaceId, job.labels) : null;
  const cost =
    book && completedAt
      ? await estimateJobCost(db, book, {
          id: job.id,
          labels: values.labels,
          runnerName: values.runnerName,
          runnerGroupName: values.runnerGroupName,
          repositoryId: repository.id,
          startedAt,
          completedAt,
        })
      : null;
  // A final cost (a receipt or a provider's report) can land before a late `completed`: keep it.
  const final = sql`${table.costBasis} in (${sql.join(
    FINAL_BASES.map((basis) => sql`${basis}`),
    sql`, `,
  )})`;
  const keepFinal = (column: string, current: unknown) =>
    sql`case when ${final} then ${current} else ${sql.raw(`excluded.${column}`)} end`;
  const started = {
    runnerName: sql`coalesce(excluded.runner_name, ${table.runnerName})`,
    runnerGroupName: sql`coalesce(excluded.runner_group_name, ${table.runnerGroupName})`,
    machineId: sql`coalesce(${table.machineId}, excluded.machine_id)`,
    queuedAt: queuedTime(createdAt),
    startedAt: sql`coalesce(excluded.started_at, ${table.startedAt})`,
    updatedAt: sql`excluded.updated_at`,
    // The row was written with the labels the job asked for: a Balance job that moved adds one.
    ...(values.labels !== job.labels && { labels: sql`excluded.labels` }),
  };
  const write = db
    .insert(table)
    .values(cost ? { ...values, ...cost } : values)
    .onConflictDoUpdate({
      target: table.id,
      // Before it finishes, a delivery leaves completed_at and the finish out of the update: four
      // indexes hold completed_at, and D1 bills a write to each index an update names.
      set: completedAt
        ? {
            ...started,
            conclusion: sql`excluded.conclusion`,
            completedAt: sql`excluded.completed_at`,
            ranSteps: sql`excluded.ran_steps`,
            failedStep: sql`excluded.failed_step`,
            steps: sql`excluded.steps`,
            ...(cost && {
              usageType: keepFinal("usage_type", table.usageType),
              provider: keepFinal("provider", table.provider),
              costMicros: keepFinal("cost_micros", table.costMicros),
              costBasis: keepFinal("cost_basis", table.costBasis),
            }),
          }
        : started,
      setWhere: sql`${table.completedAt} is null`,
    })
    // A row comes back only when this delivery wrote it, so a redelivered `completed` returns
    // nothing and the job's spend is counted once. Job counts and runner waits are rebuilt from
    // finished rows by the crons (rebuildJobCounts, rebuildRunnerWaits); spend is added here,
    // since spend limits read it as jobs finish. Picks only route their run, so they don't count.
    .returning({ id: table.id });
  // A job that finished in an hour the job rollup already built has it built again. Picks too: the
  // rollup leaves them out, but the Router page's saved days count them (job-report-days.ts). In
  // one batch, since a retry finds the job written and can't tell whether its day was marked.
  const mark =
    completedAt && markDirtyTimes(db, installationId, [completedAt.getTime()], Date.now());
  const [written] = await writeMarked(db, mark, write);
  // Even when nothing was written: a retry may follow a write whose copy was never queued.
  copyToHistory({ jobTiming: [job.id] });
  if (written && book && completedAt && !usesRelayRunner(job.labels)) {
    try {
      await addProviderSpend(db, book, {
        installationId,
        runner: hostedRunner(job.labels, job.runnerGroupName ?? null),
        startedAt,
        completedAt,
      });
    } catch (error) {
      // The row says the job is finished, so the queue's retry would skip the spend and the job
      // would never be counted. Reopen it so the retry writes it, and counts it, again.
      await db.update(table).set({ completedAt: null }).where(eq(table.id, job.id));
      copyToHistory({ jobTiming: [job.id] });
      throw error;
    }
    if (startedAt && job.runnerName) return finishedRun(startedAt, completedAt);
  }
  return null;
}

/**
 * When a stored job began waiting for a runner. GitHub sends `queued` once a job's concurrency group
 * or approval lets it go, and its created_at is from before that, so the first `queued` delivery's
 * time wins. Every other delivery only knows created_at. A `queued` delivery that came after the job
 * started was late, and says nothing.
 */
function queuedTime(createdAt: Date | null) {
  const created = createdAt?.getTime() ?? null;
  const from = sql`(case when ${table.queuedAt} > ${created ?? 0} then ${table.queuedAt} else excluded.queued_at end)`;
  const startedAt = sql`coalesce(excluded.started_at, ${table.startedAt})`;
  return sql`case when ${startedAt} < ${from} then ${created} else ${from} end`;
}

/** A finished job's run time, and the minutes GitHub bills for it (as BILLED_MINUTES). */
export interface FinishedRun {
  runMs: number;
  billedMinutes: number;
}

function finishedRun(startedAt: Date, completedAt: Date): FinishedRun {
  const runMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
  return { runMs, billedMinutes: roundedMinutes(runMs) };
}

/** A job's job_timing row from its workflow_job payload. Also how imported jobs are written. */
export function jobTimingValues(
  installationId: number,
  repository: WorkflowJobMessage["repository"],
  delivered: WorkflowJobMessage["job"],
) {
  // An ingress that predates the parser's fix passes GitHub's "" for "no runner" through.
  const job = {
    ...delivered,
    runnerName: delivered.runnerName || null,
    runnerGroupName: delivered.runnerGroupName || null,
  };
  const finished = job.status === "completed";
  const completedAt = finished ? parseDate(job.completedAt) : null;
  const queuedAt = parseDate(job.createdAt);
  const startedAt = parseDate(job.startedAt);
  return {
    job,
    finished,
    completedAt,
    queuedAt,
    startedAt,
    values: {
      id: job.id,
      installationId,
      repositoryId: repository.id,
      repositoryFullName: repository.fullName,
      runId: job.runId,
      runAttempt: job.runAttempt,
      workflowName: job.workflowName,
      name: job.name,
      labels: ranOnLabels(job.labels, job.runnerName),
      conclusion: finished ? job.conclusion : null,
      runnerName: job.runnerName,
      runnerGroupName: job.runnerGroupName ?? null,
      machineId: addedRunner(installationId, repository.id, job.runnerName, job.runnerGroupName),
      queuedAt,
      startedAt,
      completedAt,
      ranSteps: finished ? (job.ranSteps ?? null) : null,
      failedStep: finished ? failedStep(job.steps) : null,
      steps: finished ? stepTimes(job.steps) : null,
    },
  };
}

/** The first step of a finished job that failed, as "3. Run tests", or null when none did. */
export function failedStep(
  steps: { name: string; number: number; conclusion: string | null }[] = [],
) {
  const step = steps.find((each) => each.conclusion === "failure");
  return step ? `${step.number}. ${step.name}` : null;
}

// Days rolled up per hourly run, so a backlog clears over a few runs instead of one long one.
const ROLLUP_DAYS_PER_RUN = 10;
// A job GitHub never said finished (a lost `completed` webhook) is dropped this long after it was
// first seen: past a day in the queue and five days running, GitHub has given up on it too.
export const UNFINISHED_RETENTION_DAYS = 7;

/**
 * The hourly cleanup: rolls finished jobs past RAW_RETENTION_DAYS up into job_timing_daily, drops
 * daily rows, job counts, signal days, runner waits and provider spend months past the report's
 * range, drops pull request files past the raw range, and drops unfinished jobs GitHub has given up on. Returns how many job_timing rows went.
 */
export async function purgeOldJobTimings(
  db: Db,
  now = Date.now(),
  archive: ArchiveStreams = {},
): Promise<number> {
  // Rolled up first, so a day that has just aged out of the report's range goes in this run.
  const finished = await rollUpJobTimings(db, now, archive);
  const retained = new Date(now - JOB_TIMING_RETENTION_DAYS * DAY_MS);
  const [unfinished] = await Promise.all([
    purgeBefore(
      db,
      table,
      table.createdAt,
      new Date(now - UNFINISHED_RETENTION_DAYS * DAY_MS),
      isNull(table.completedAt),
    ),
    purgeBefore(db, daily, daily.day, retained),
    purgeBefore(db, jobCountHour, jobCountHour.hour, retained),
    purgeBefore(db, jobCount, jobCount.hour, retained),
    purgeBefore(db, jobCountDay, jobCountDay.day, retained),
    purgeBefore(db, signalDay, signalDay.day, retained),
    purgeBefore(db, runnerWaitDay, runnerWaitDay.day, retained),
    purgeBefore(db, aiUsageDay, aiUsageDay.day, retained),
    // Pull request files are read back for the last LIVE_DAYS; a pull request still running past
    // that is read again.
    purgeBefore(
      db,
      pullRequestPaths,
      pullRequestPaths.readAt,
      new Date(now - (LIVE_DAYS + 1) * DAY_MS),
    ),
    // Spend limits only read the current month; older months go once they start before the range.
    purgeBefore(db, providerSpendMonth, providerSpendMonth.month, retained),
  ]);
  return finished + unfinished;
}

/**
 * Moves each UTC day of finished jobs older than RAW_RETENTION_DAYS out of job_timing and into
 * job_timing_daily (and its routed jobs into routed_job_day), oldest first, up to ROLLUP_DAYS_PER_RUN days. Each day's sums and its delete
 * run as one batch, which D1 runs as a transaction, so no job is ever counted twice or lost. A
 * day already partly rolled up (a job that finished late) adds to its rows. Jobs the report
 * doesn't count (skipped, or never run) are dropped from D1. With the archive bound, every job of
 * the day goes to it first (src/ingest/archive.ts), and a day that doesn't send stays for the next
 * run. Returns how many rows went.
 */
export async function rollUpJobTimings(
  db: Db,
  now = Date.now(),
  archive: ArchiveStreams = {},
): Promise<number> {
  const cutoff = new Date(utcDay(now - RAW_RETENTION_DAYS * DAY_MS));
  const d1 = db.$client;
  let moved = 0;
  for (let i = 0; i < ROLLUP_DAYS_PER_RUN; i += 1) {
    // job_timing_completed_idx.
    const [oldest] = await db
      .select({ completedAt: table.completedAt })
      .from(table)
      .where(lt(table.completedAt, cutoff))
      .orderBy(asc(table.completedAt))
      .limit(1);
    if (!oldest?.completedAt) break;
    const start = utcDay(oldest.completedAt.getTime());
    const end = start + DAY_MS;
    if (archive.jobs && !(await archiveJobDay(db, archive.jobs, start, end))) break;
    const [, , , deleted] = await d1.batch([
      d1.prepare(ROLLUP_SQL).bind(start, end),
      prepare(db, routedDayRollup(db, start, end)),
      costDayRollup(db, start, end),
      d1
        .prepare("delete from job_timing where completed_at >= ?1 and completed_at < ?2")
        .bind(start, end),
    ]);
    moved += deleted.meta.changes ?? 0;
  }
  return moved;
}

// One day's counted jobs (the same filter and sums as usageReport), added to job_timing_daily.
// The upsert's SELECT needs a WHERE for SQLite to parse its ON CONFLICT.
const ROLLUP_SQL = `
  insert into job_timing_daily (
    installation_id, day, repository_id, repository_full_name, labels, runner_group_name,
    jobs, short_jobs, run_ms, billed_minutes, short_billed_minutes
  )
  select installation_id, ?1, repository_id, max(repository_full_name), labels, runner_group,
    count(*), sum(run_ms < ${SHORT_JOB_SECONDS * 1000}), sum(run_ms), sum(billed),
    sum(case when run_ms < ${SHORT_JOB_SECONDS * 1000} then billed else 0 end)
  from (
    select installation_id, repository_id, repository_full_name, labels,
      coalesce(runner_group_name, '') as runner_group,
      max(0, completed_at - started_at) as run_ms,
      max(1, (max(0, completed_at - started_at) + 59999) / 60000) as billed
    from job_timing
    where completed_at >= ?1 and completed_at < ?2
      and started_at is not null and runner_name is not null
      and coalesce(conclusion, '') != 'skipped'
  )
  where true
  group by installation_id, repository_id, labels, runner_group
  on conflict (installation_id, day, repository_id, labels, runner_group_name) do update set
    repository_full_name = excluded.repository_full_name,
    jobs = job_timing_daily.jobs + excluded.jobs,
    short_jobs = job_timing_daily.short_jobs + excluded.short_jobs,
    run_ms = job_timing_daily.run_ms + excluded.run_ms,
    billed_minutes = job_timing_daily.billed_minutes + excluded.billed_minutes,
    short_billed_minutes = job_timing_daily.short_billed_minutes + excluded.short_billed_minutes`;

// The usage report's job length buckets, in seconds.
const LENGTH_BUCKETS = [10, 30, 60, 120, 300, 600, 1800];

/**
 * The workspace's finished jobs in the window: how many ran under a minute, and what
 * GitHub's round-up cost. Counts only jobs a runner ran (not skipped, not cancelled while queued).
 * Totals, runners and lengths come from the job rollup's hours and repositories from
 * job_detail_day (src/reports/job-rollup-read.ts), for exactly the jobs in the window. Days that
 * have left job_timing come from job_timing_daily, whole days only: the range's first, partial day is
 * left out of those. Single jobs are read from `source`.
 */
export async function usageReport(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters = {},
  source = d1Source(db, workspaceId),
): Promise<Omit<UsageReport, "routed">> {
  const now = Date.now();
  const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
  const prices = pricePeriods(book, table.completedAt, window.from, window.to);
  const { ran, repos, lengths } = hasRunFilters(filters)
    ? await filteredUsage(db, source, window, prices, filters)
    : await rolledUpUsage(db, book, workspaceId, window, source);

  const billedOn = billedMinutesReader();
  // Label sets repeat across repos and hours: read each once.
  const runners = new Map<string, Runner>();
  const priced = (row: UsageGroup) => {
    const runner = runnerFor(runners, book, row, now);
    const { labels, runnerGroupName } = row;
    const pricedAt = prices.at(prices.of(row.at));
    const isPublic = row.private === false;
    const perMinute =
      jobPerMinute(
        book,
        runner.provider,
        runner.env,
        labels,
        runnerGroupName,
        pricedAt,
        isPublic,
      ) ?? rateFor(book, runner.cls, row.private, pricedAt);
    const runSeconds = row.runMs / 1000;
    const billedMinutes = billedOn(labels, runnerGroupName, row.runMs, row.billedMinutes);
    const shortBilledMinutes = billedOn(
      labels,
      runnerGroupName,
      row.shortRunMs,
      row.shortBilledMinutes,
    );
    const sums: UsageCounters = {
      jobs: row.jobs,
      shortJobs: row.shortJobs,
      runSeconds,
      billedMinutes,
      shortBilledMinutes,
      cost: billedMinutes * perMinute,
      shortCost: shortBilledMinutes * perMinute,
      roundingCost: (billedMinutes - runSeconds / 60) * perMinute,
    };
    return { runner, sums };
  };

  const totals = zero();
  const byRunner = new Map<string, UsageRow>();
  const envs = new Map<string, Environment>();
  for (const row of ran) {
    const { runner, sums } = priced(row);
    add(totals, sums);
    const { env } = runner;
    envs.set(env.key, envs.get(env.key) ?? env);
    const byEnv = byRunner.get(env.key) ?? {
      key: env.key,
      label: env.label,
      perMinute: runner.perMinute,
      ...zero(),
    };
    add(byEnv, sums);
    byRunner.set(env.key, byEnv);
  }

  const byRepository = new Map<string, UsageReport["byRepository"][number]>();
  for (const row of repos) {
    const { sums } = priced(row);
    const repo = byRepository.get(row.repository) ?? {
      repository: row.repository,
      private: row.private,
      jobs: 0,
      shortJobs: 0,
      shortCost: 0,
    };
    repo.jobs += sums.jobs;
    repo.shortJobs += sums.shortJobs;
    repo.shortCost += sums.shortCost;
    byRepository.set(row.repository, repo);
  }

  // Machines by their names and sizes.
  await nameMachines(db, workspaceId, envs);
  for (const row of byRunner.values()) {
    const env = envs.get(row.key)!;
    row.label = env.label;
    if (env.size) row.size = env.size;
  }

  return {
    days: windowDays(window),
    shortJobSeconds: SHORT_JOB_SECONDS,
    totals: rounded(totals),
    wholeMinutes: total(ran, (row) => row.billedMinutes),
    byRunner: [...byRunner.values()]
      .map(rounded)
      .sort((a, b) => b.shortCost - a.shortCost || b.jobs - a.jobs || a.key.localeCompare(b.key)),
    byRepository: [...byRepository.values()]
      .map((repo) => ({ ...repo, shortCost: cents(repo.shortCost) }))
      .sort(
        (a, b) =>
          b.shortCost - a.shortCost ||
          b.shortJobs - a.shortJobs ||
          a.repository.localeCompare(b.repository),
      )
      .slice(0, 10),
    lengths,
  };
}

/** Jobs that share a runner and a price, summed. */
interface UsageGroup {
  /** When they ran, for the price then. */
  at: number;
  labels: string[];
  runnerGroupName: string | null;
  machineId: string | null;
  /** Null when unknown, which prices as private. */
  private: boolean | null;
  jobs: number;
  shortJobs: number;
  runMs: number;
  billedMinutes: number;
  shortRunMs: number;
  shortBilledMinutes: number;
}

interface UsageRows {
  /** Every job, by runner. */
  ran: UsageGroup[];
  /** The same jobs, by repository too. */
  repos: (UsageGroup & { repository: string })[];
  lengths: UsageReport["lengths"];
}

// LENGTH_BUCKETS' counts, from how many jobs ran under each edge and how many ran at all.
function lengthsOf(under: (ms: number) => number, jobs: number): UsageReport["lengths"] {
  const counts = [...LENGTH_BUCKETS.map((seconds) => under(seconds * 1000)), jobs];
  return [...LENGTH_BUCKETS, null].map((edge, i) => ({
    under: edge,
    jobs: counts[i]! - (counts[i - 1] ?? 0),
  }));
}

async function rolledUpUsage(
  db: Db,
  book: PriceBook,
  workspaceId: string,
  window: Window,
  source: JobSource,
): Promise<UsageRows> {
  const installationId = await installationOf(db, workspaceId);
  if (installationId === null) return { ran: [], repos: [], lengths: lengthsOf(() => 0, 0) };
  // One read after another, so webhooks get in between.
  const older = await dailyUsage(db, book, installationId, window);
  // A day is in job_timing_daily or job_timing. The rollup keeps some of the first's days too.
  const from = Math.max(window.from, ...older.map((row) => row.at + DAY_MS));
  const recent = { from, to: window.to };
  const hours = (await settledJobRollup(db, installationId, recent, source)).filter(
    (row) => row.ran === 1,
  );
  const days = await settledJobDetail(db, installationId, recent, { source });
  const visibility = await repoPrivacy(
    db,
    days.map((row) => row.repositoryId),
  );

  const runnerOf = rowRunners();
  const groupOf = (row: JobRollupRow | JobDetailRow, shortRunMs: number) => {
    const { labels, runnerGroupName, machineId } = runnerOf(row);
    return {
      at: row.at,
      labels,
      runnerGroupName,
      machineId,
      jobs: row.jobs,
      shortJobs: row.shortJobs,
      runMs: row.runMs,
      billedMinutes: row.roundedMinutes,
      shortRunMs: row.shortJobs === row.jobs ? row.runMs : Math.min(shortRunMs, row.runMs),
      shortBilledMinutes: row.shortRoundedMinutes,
    };
  };
  // Short jobs' own run time, which only runners billed by the second need, is about what the
  // histograms say. job_detail_day has none, so there a short job takes its runner's average.
  const shortMs = (row: JobRollupRow) =>
    histogramTime(row.okRunHist, SHORT_JOB_SECONDS * 1000) +
    histogramTime(row.otherRunHist, SHORT_JOB_SECONDS * 1000);
  const short = new Map<string, { jobs: number; ms: number }>();
  const runs: Histogram = {};
  const ran: UsageGroup[] = [];
  for (const row of hours) {
    const group = groupOf(row, shortMs(row));
    ran.push({ ...group, private: row.public ? false : null });
    const sum = short.get(row.runner) ?? { jobs: 0, ms: 0 };
    sum.jobs += group.shortJobs;
    sum.ms += group.shortRunMs;
    short.set(row.runner, sum);
    addHistogram(runs, row.okRunHist);
    addHistogram(runs, row.otherRunHist);
  }
  const repos = days
    // Repository 0 is a day's least busy jobs summed together, in no repository of their own.
    .filter((row) => row.repositoryId !== 0)
    .map((row) => {
      const { jobs, ms } = short.get(row.runner) ?? { jobs: 0, ms: 0 };
      return {
        ...groupOf(row, jobs ? (row.shortJobs * ms) / jobs : 0),
        repository: row.repository,
        private: visibility.get(row.repositoryId) ?? null,
      };
    });
  return {
    ran: [...ran, ...older],
    repos: [...repos, ...older],
    // Only the hours have lengths.
    lengths: lengthsOf(
      (ms) => histogramCount(runs, ms),
      total(hours, (row) => row.jobs),
    ),
  };
}

// The rollups don't know who or what started a job, so a filtered report reads job_timing, a day at a
// time: the last RAW_RETENTION_DAYS.
async function filteredUsage(
  db: Db,
  source: JobSource,
  window: Window,
  prices: PricePeriods,
  filters: RunFilters,
): Promise<UsageRows> {
  const parts = await readJobsByDay(source, window, (part) =>
    filteredRows(source, part, prices, filters),
  );
  const found = parts.flat();
  const privacy = await repoPrivacy(
    db,
    found.map((row) => row.repositoryId),
  );
  const rows = found.map((row) => ({ ...row, private: privacy.get(row.repositoryId) ?? null }));
  return {
    ran: rows,
    repos: rows,
    lengths: lengthsOf(
      (ms) => total(rows, (row) => row.under[LENGTH_BUCKETS.indexOf(ms / 1000)]!),
      total(rows, (row) => row.jobs),
    ),
  };
}

type PricePeriods = ReturnType<typeof pricePeriods>;

async function filteredRows(
  source: JobSource,
  { from, to }: Window,
  prices: PricePeriods,
  filters: RunFilters,
) {
  const isShort = sql`(${DURATION_MS} < ${SHORT_JOB_SECONDS * 1000})`;
  // Jobs under each LENGTH_BUCKETS edge, for the report's lengths.
  const under = LENGTH_BUCKETS.map(
    (seconds, i) => sql`${countIf(sql`${DURATION_MS} < ${seconds * 1000}`)} as ${sql.raw(`u${i}`)}`,
  );
  const rows = await source.all<FilteredRow>(sql`
    select ${prices.period} as period, ${LABELS_TEXT} as labels,
      ${table.runnerGroupName} as "runnerGroupName", ${table.machineId} as "machineId",
      ${table.repositoryId} as "repositoryId", ${table.repositoryFullName} as repository,
      count(*) as jobs, ${countIf(isShort)} as "shortJobs", sum(${DURATION_MS}) as "runMs",
      sum(${BILLED_MINUTES}) as "billedMinutes",
      sum(case when ${isShort} then ${DURATION_MS} else 0 end) as "shortRunMs",
      sum(case when ${isShort} then ${BILLED_MINUTES} else 0 end) as "shortBilledMinutes",
      ${sql.join(under, sql`, `)}
    from ${table}
    where ${windowWhere(source.owner, new Date(from), to)} and ${jobFilterSql(filters)}
    group by 1, 2, 3, 4, 5, 6`);
  return rows.map(({ period, labels, ...row }) => ({
    ...row,
    ...summed(row),
    labels: JSON.parse(labels) as string[],
    at: prices.at(Number(period)),
    under: LENGTH_BUCKETS.map((_, i) => Number(row[`u${i}`])),
  }));
}

type FilteredRow = Record<(typeof SUMMED)[number], number> &
  Record<`u${number}`, number> & {
    period: number;
    labels: string;
    runnerGroupName: string | null;
    machineId: string | null;
    repositoryId: number;
    repository: string;
  };

// A row's sums, which D1 may answer as strings.
const summed = (row: Record<(typeof SUMMED)[number], unknown>) =>
  Object.fromEntries(SUMMED.map((key) => [key, Number(row[key])])) as Record<
    (typeof SUMMED)[number],
    number
  >;
const SUMMED = [
  "jobs",
  "shortJobs",
  "runMs",
  "billedMinutes",
  "shortRunMs",
  "shortBilledMinutes",
] as const;

// The same sums from job_timing_daily, for whole days that start in the window.
async function dailyUsage(db: Db, book: PriceBook, installationId: number, { from, to }: Window) {
  const prices = pricePeriods(book, daily.day, from, to);
  const rows = await db
    .select({
      at: sql<number>`max(${daily.day})`,
      labels: daily.labels,
      runnerGroupName: daily.runnerGroupName,
      repository: daily.repositoryFullName,
      private: schema.githubRepository.private,
      jobs: sql<number>`sum(${daily.jobs})`,
      shortJobs: sql<number>`sum(${daily.shortJobs})`,
      runMs: sql<number>`sum(${daily.runMs})`,
      billedMinutes: sql<number>`sum(${daily.billedMinutes})`,
      // Short jobs' own run time isn't kept: at most a minute each, and no more than all the jobs'.
      shortRunMs: sql<number>`sum(min(${daily.shortBilledMinutes} * 60000, ${daily.runMs}))`,
      shortBilledMinutes: sql<number>`sum(${daily.shortBilledMinutes})`,
    })
    .from(daily)
    .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, daily.repositoryId))
    .where(
      and(
        eq(daily.installationId, installationId),
        gte(daily.day, new Date(from)),
        lt(daily.day, new Date(to)),
        sql`lower(${daily.labels}) not like ${`%"${RELAYRUNNER_LABEL}"%`}`,
      ),
    )
    .groupBy(
      ...prices.groupBy,
      daily.labels,
      daily.runnerGroupName,
      daily.repositoryFullName,
      schema.githubRepository.private,
    );
  return rows.map((row) => ({
    ...row,
    ...summed(row),
    // The last of the group's days, all in one price period.
    at: Number(row.at),
    runnerGroupName: row.runnerGroupName || null,
    // The daily sums don't keep the machine: older machine jobs count under their group.
    machineId: null,
  }));
}

interface Runner {
  env: Environment;
  provider: string;
  cls: RunnerClass;
  /** What a minute costs there now, in a private repo, as the table shows it. */
  perMinute: number;
}

function runnerFor(
  runners: Map<string, Runner>,
  book: PriceBook,
  row: { labels: string[]; runnerGroupName: string | null; machineId: string | null },
  now: number,
): Runner {
  const id = `${JSON.stringify(row.labels)}\0${row.runnerGroupName ?? ""}\0${row.machineId ?? ""}`;
  let runner = runners.get(id);
  if (!runner) {
    const env = environmentFor(row.labels, row.runnerGroupName, row.machineId);
    const provider = providerOfEnvironment(env.key, isCatalogProvider);
    const cls = runnerClass(row.labels, row.runnerGroupName);
    const perMinute =
      jobPerMinute(book, provider, env, row.labels, row.runnerGroupName, now, false) ??
      classRate(book, cls, now);
    runner = { env, provider, cls, perMinute };
    runners.set(id, runner);
  }
  return runner;
}

const total = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce((sum, row) => sum + value(row), 0);

function zero(): UsageCounters {
  return Object.fromEntries(USAGE_COUNTERS.map((key) => [key, 0])) as UsageCounters;
}

function add(into: UsageCounters, sums: UsageCounters) {
  for (const key of USAGE_COUNTERS) into[key] += sums[key];
}

function rounded<T extends UsageCounters>(row: T): T {
  return {
    ...row,
    cost: cents(row.cost),
    shortCost: cents(row.shortCost),
    roundingCost: cents(row.roundingCost),
    billedMinutes: tenths(row.billedMinutes),
    shortBilledMinutes: tenths(row.shortBilledMinutes),
    runSeconds: Math.round(row.runSeconds),
  };
}

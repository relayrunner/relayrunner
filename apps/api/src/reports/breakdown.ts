/**
 * Where CI time went, cut one way: the workspace's jobs in a window summed by repository, workflow,
 * job, person, branch, trigger, coding agent, provider, runner, job type or operating system,
 * optionally a day at a time, narrowed by the run filters and to one repo. For agents (the MCP server's get_breakdown), so one general
 * question ("which workflow runs most per day?", "what did agent branches cost?") needs one call.
 *
 * Counts the jobs a runner ran, picks left out, like job times. Cost is estimated at GitHub's rates
 * after rounding each job up to a minute, as Usage's minutes per pull request does: self-hosted
 * runners and machines cost nothing, and a label GitHub doesn't price counts at its smallest Linux
 * rate. Runs count workflow runs (a re-run counts once) and only for the cuts a whole run falls in.
 *
 * Database cost: the cuts the job rollups hold (rolledUp) read their rows (job-rollup-read.ts). The
 * others, and any filtered by more than a workflow, read job_timing a day at a time: a range of
 * job_timing_installation_idx, each job joined to its run by workflow_run's primary key, grouped by
 * the cut's columns, what prices a job, and the day. The route keeps the window within
 * RAW_RETENTION_DAYS, which is as far back as job_timing goes. Single jobs and runs can come from
 * Postgres instead (job-source.ts).
 */
import {
  BREAKDOWN_DEFAULT_ROWS,
  type BreakdownBy,
  type BreakdownSort,
  hasRunFilters,
  runAgent,
  type RunFilters,
} from "@relayrunner/api-types";
import { type SQL, sql } from "drizzle-orm";
import { readJobTypeSources } from "../ai/job-type.ts";
import { aiAccess } from "../ai/settings.ts";
import { type Db, schema } from "../db/index.ts";
import type { JobDetailRow } from "../ingest/job-detail.ts";
import type { JobRollupRow } from "../ingest/job-rollup.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { DAY_MS } from "../time.ts";
import { providerOfEnvironment } from "@relayrunner/providers";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { billedMinutesReader } from "./billed-minutes.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source, type JobSource } from "./job-source.ts";
import { environmentFor, nameMachines } from "./environments.ts";
import {
  installationOf,
  rowRunners,
  settledJobDetail,
  settledJobRollup,
} from "./job-rollup-read.ts";
import type { Environment } from "./job-times.ts";
import {
  BILLED_MINUTES,
  countIf,
  DURATION_MS,
  FAILED,
  LABELS_TEXT,
  matrixName,
  RUNNER_FAILED,
  WAIT_MS,
  WAITED_MS,
  windowWhere,
} from "./job-sql.ts";
import { repoPrivacy } from "./repo-privacy.ts";
import type { Window } from "./report-window.ts";
import { cents, type JobOs, jobOs, pricePeriods, tenths } from "./runner-rates.ts";
import { minuteRate } from "./minute-rates.ts";
import { jobFilterSql, PERSON } from "./run-filters.ts";

const job = schema.jobTiming;
const run = schema.workflowRun;

/** The columns each cut groups by, besides what prices a job. */
const COLUMNS: Record<BreakdownBy, SQL[]> = {
  repository: [sql`${job.repositoryFullName}`],
  workflow: [sql`${job.repositoryFullName}`, sql`${job.workflowName}`],
  job: [sql`${job.repositoryFullName}`, sql`${job.workflowName}`, sql`${job.name}`],
  person: [PERSON],
  branch: [sql`${run.headBranch}`],
  trigger: [sql`${run.event}`],
  agent: [sql`${run.agent}`, sql`${run.headBranch}`],
  provider: [],
  runner: [],
  job_type: [sql`${job.repositoryId}`, sql`${job.workflowName}`, sql`${job.name}`],
  // From the labels, which every group already has.
  os: [],
};

/** The cuts a whole run falls in, so its runs add up across rows. */
const RUN_LEVEL = new Set<BreakdownBy>([
  "repository",
  "workflow",
  "person",
  "branch",
  "trigger",
  "agent",
]);

export interface BreakdownCounts {
  /** Workflow runs, a re-run counting once; null for cuts that split a run. */
  runs: number | null;
  jobs: number;
  /** Time jobs ran, start to finish. */
  minutes: number;
  /** Minutes after rounding each job up to a whole minute. */
  billedMinutes: number;
  /** Estimated USD at GitHub's rates; 0 on self-hosted runners and machines. */
  cost: number;
  /** Jobs that failed or timed out. */
  failures: number;
  /** Of those, jobs the runner gave up on before any step ran. */
  runnerFailures: number;
  /** Average wait for a runner, queued to started, or null when no job knows it. */
  waitSeconds: number | null;
}

export interface BreakdownRow extends BreakdownCounts {
  /** What the row is: a repo, a workflow's or job's name, a login, a provider id, ... */
  key: string;
  /** For workflow and job rows. */
  repository?: string;
  workflow?: string | null;
  /** A runner's name and kind, for runner rows. */
  label?: string;
  detail?: string;
  /** With `perDay`: minutes, jobs and runs on each of `days`, oldest first. */
  perDay?: { minutes: number[]; jobs: number[]; runs?: number[] };
}

export interface Breakdown {
  by: BreakdownBy;
  from: number;
  to: number;
  /** With `perDay`: each day, as YYYY-MM-DD in the reader's time zone. */
  days?: string[];
  /** Every job in the window, whatever the cut. */
  total: BreakdownCounts;
  /** The top `limit` rows by `sort`. */
  rows: BreakdownRow[];
  /** The rows past `limit`, added up, or null when none were left out. */
  rest: (BreakdownCounts & { rows: number }) | null;
  /** For job_type: whether AI may classify the workspace's jobs. Without it every job is "unknown". */
  ai?: boolean;
}

export interface BreakdownOptions {
  by: BreakdownBy;
  filters?: RunFilters;
  /** Only this repo's jobs, by its full name. */
  repo?: string;
  perDay?: boolean;
  /** Minutes east of UTC, so days end at the reader's midnight. */
  utcOffset?: number;
  sort?: BreakdownSort;
  limit?: number;
  now?: number;
  /** Where single jobs and runs are read from: D1 when there is none. */
  source?: JobSource;
}

type Sums = Omit<BreakdownCounts, "waitSeconds" | "runs"> & {
  runs: number;
  waitMs: number;
  waits: number;
};

const emptySums = (): Sums => ({
  runs: 0,
  jobs: 0,
  minutes: 0,
  billedMinutes: 0,
  cost: 0,
  failures: 0,
  runnerFailures: 0,
  waitMs: 0,
  waits: 0,
});

function addSums(into: Sums, from: Sums) {
  for (const key of Object.keys(into) as (keyof Sums)[]) into[key] += from[key];
}

function counts(sums: Sums, runLevel: boolean): BreakdownCounts {
  return {
    runs: runLevel ? sums.runs : null,
    jobs: sums.jobs,
    minutes: tenths(sums.minutes),
    billedMinutes: tenths(sums.billedMinutes),
    cost: cents(sums.cost),
    failures: sums.failures,
    runnerFailures: sums.runnerFailures,
    waitSeconds: sums.waits ? Math.round(sums.waitMs / sums.waits / 1000) : null,
  };
}

/** Jobs of one group on one runner, summed, from whichever table was read. */
interface Part {
  /** The values of the cut's COLUMNS, or null for jobs a rollup holds without their names. */
  dims: Dims | null;
  /** Counted from the epoch, in the reader's time zone. */
  day: number;
  /** When they ran, for the price then. */
  at: number;
  labels: string;
  runnerGroupName: string | null;
  machineId: string | null;
  isPrivate: boolean | null;
  /** Null where the runs are listed on their own (readRuns). */
  runs: number | null;
  jobs: number;
  runMs: number;
  billed: number;
  failures: number;
  runnerFailures: number;
  waitMs: number;
  waits: number;
}
type Dims = (string | number | null)[];

type Row = Record<`d${number}`, string | number | null> & {
  day: number;
  period: number;
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  repository_id: number;
  jobs: number;
  run_ms: number;
  billed: number;
  failures: number;
  runner_failures: number;
  wait_ms: number | null;
  waits: number;
};

type RunRow = Record<`d${number}`, string | number | null> & { day: number; run: number };

const dims = (row: Record<string, unknown>, n: number) =>
  Array.from({ length: n }, (_, i) => row[`d${i}`] as string | number | null);

// The cuts by what a job was, which job_detail_day's rows are named by.
const DETAIL_CUTS = new Set<BreakdownBy>(["repository", "workflow", "job", "job_type"]);

/**
 * Which rollup answers a cut: job_rollup_hour for who ran the jobs, job_detail_day for what they
 * were, or null when neither can. The hours don't know a job's repo or workflow, and neither knows a
 * run's starter or branch. Days that end at a midnight between two of the rollup's rows can't be told
 * apart.
 */
function rollupFor({
  by,
  filters = {},
  repo: repoName,
  perDay,
  utcOffset = 0,
}: BreakdownOptions): "hours" | "days" | null {
  const { workflow, ...ofRuns } = filters;
  if (hasRunFilters(ofRuns)) return null;
  const byRunner = by === "provider" || by === "runner" || by === "os";
  if (!byRunner && !DETAIL_CUTS.has(by)) return null;
  const table = byRunner && !repoName && !workflow ? "hours" : "days";
  const rowMinutes = table === "hours" ? 60 : 24 * 60;
  return perDay && utcOffset % rowMinutes !== 0 ? null : table;
}

/**
 * The cut's parts from the rollup rollupFor names, or null when it can't answer: only one workflow's
 * jobs are asked for, and a day's least busy jobs are held without their names (capRows).
 */
async function rolledUp(
  db: Db,
  workspaceId: string,
  window: Window,
  rollup: "hours" | "days",
  { by, filters: { workflow } = {}, repo: repoName, source }: BreakdownOptions,
  dayOf: (at: number) => number,
): Promise<Part[] | null> {
  const installationId = await installationOf(db, workspaceId);
  if (installationId === null) return [];
  const runnerOf = rowRunners();
  const part = (row: JobRollupRow | JobDetailRow, values: Dims | null): Part => {
    const { runnerGroupName, machineId } = runnerOf(row);
    return {
      dims: values,
      day: dayOf(row.at),
      at: row.at,
      labels: row.labels,
      runnerGroupName,
      machineId,
      isPrivate: row.public ? false : null,
      runs: "runs" in row ? row.runs : null,
      jobs: row.jobs,
      runMs: row.runMs,
      billed: row.roundedMinutes,
      failures: row.failed,
      runnerFailures: row.runnerFailures,
      waitMs: row.waitMs,
      waits: row.waitedJobs,
    };
  };
  if (rollup === "hours")
    return (await settledJobRollup(db, installationId, window, source))
      .filter((row) => row.ran === 1)
      .map((row) => part(row, []));
  const valuesOf = (row: JobDetailRow): Dims | null => {
    if (!DETAIL_CUTS.has(by)) return [];
    // A day's least busy jobs, summed together (capRows).
    if (!row.repositoryId) return null;
    return [by === "job_type" ? row.repositoryId : row.repository, row.workflow || null, row.job];
  };
  const rows = await settledJobDetail(db, installationId, window, {
    runs: RUN_LEVEL.has(by),
    workflow,
    source,
  });
  if (workflow && rows.some((row) => !row.repositoryId)) return null;
  return rows
    .filter((row) => !repoName || row.repository === repoName)
    .map((row) => part(row, valuesOf(row)));
}

export async function breakdown(
  db: Db,
  workspaceId: string,
  { from, to }: Window,
  options: BreakdownOptions,
): Promise<Breakdown> {
  const {
    by,
    filters = {},
    repo: repoName,
    perDay = false,
    utcOffset = 0,
    sort = "minutes",
    limit = BREAKDOWN_DEFAULT_ROWS,
    now = Date.now(),
    source = d1Source(db, workspaceId),
  } = options;
  const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
  // A rollup row is priced by its hour or day, which starts where it's timed.
  const prices = pricePeriods(book, job.completedAt, from, to);
  const offsetMs = utcOffset * 60_000;
  const firstDay = Math.floor((from + offsetMs) / DAY_MS);
  const dayCount = Math.max(1, Math.floor((to - 1 + offsetMs) / DAY_MS) - firstDay + 1);
  // Cast, since D1 may bind the numbers as reals.
  const day = perDay
    ? sql`cast((${job.completedAt} + ${offsetMs}) / ${DAY_MS} as integer)`
    : sql`0`;
  const columns = COLUMNS[by];
  const byRunner = by === "provider" || by === "runner";
  const selected = columns.map((column, i) => sql`${column} as ${sql.raw(`d${i}`)}`);
  const inRepo = repoName ? sql` and ${job.repositoryFullName} = ${repoName}` : sql``;
  const where = (part: Window) =>
    sql`${windowWhere(source.owner, new Date(part.from), part.to)} and ${jobFilterSql(filters)}${inRepo}`;
  // The installation is there for Postgres, which could read every workspace's runs for the join.
  const from_ = sql`${job} left join ${run} on ${run.id} = ${job.runId}
    and ${run.runAttempt} = ${job.runAttempt} and ${run.installationId} = ${job.installationId}`;
  const runLevel = RUN_LEVEL.has(by);

  const readParts = (window: Window) => {
    // The cut's columns and the day, what prices a job, and for the provider and runner cuts the
    // machine it ran on too.
    const grouped = [
      ...selected,
      sql`${day} as day`,
      sql`${prices.period} as period`,
      sql`${LABELS_TEXT} as labels`,
      sql`${job.runnerGroupName} as runner_group_name`,
      sql`${job.repositoryId} as repository_id`,
      sql`${byRunner ? job.machineId : sql`null`} as machine_id`,
    ];
    // Grouped by position: Postgres takes an expression with a value from the code in it as a new one
    // each time.
    const positions = sql.raw(grouped.map((_, i) => i + 1).join(", "));
    return source.all<Row>(sql`
      select ${sql.join(grouped, sql`, `)},
        count(*) as jobs, sum(${DURATION_MS}) as run_ms, sum(${BILLED_MINUTES}) as billed,
        ${countIf(FAILED)} as failures, ${countIf(RUNNER_FAILED)} as runner_failures,
        sum(${WAITED_MS}) as wait_ms, count(${WAIT_MS}) as waits
      from ${from_}
      where ${where(window)}
      group by ${positions}`);
  };
  const partsOf = async (rows: Row[]): Promise<Part[]> => {
    const privacy = await repoPrivacy(
      db,
      rows.map((row) => Number(row.repository_id)),
    );
    return rows.map((row) => ({
      dims: dims(row, columns.length),
      day: Number(row.day),
      at: prices.at(Number(row.period)),
      labels: row.labels,
      runnerGroupName: row.runner_group_name,
      machineId: row.machine_id,
      isPrivate: privacy.get(Number(row.repository_id)) ?? null,
      runs: null,
      jobs: Number(row.jobs),
      runMs: Number(row.run_ms),
      billed: Number(row.billed),
      failures: Number(row.failures),
      runnerFailures: Number(row.runner_failures),
      waitMs: Number(row.wait_ms ?? 0),
      waits: Number(row.waits),
    }));
  };
  // Runs don't add up across what prices a job (one run's jobs can run on several runners) or
  // across days, so they're listed on their own, and only for the cuts a whole run falls in.
  const readRuns = async (window: Window) =>
    runLevel
      ? await source.all<RunRow>(sql`
          select distinct ${sql.join([...selected, sql`${day} as day`, sql`${job.runId} as run`], sql`, `)}
          from ${from_} where ${where(window)}
          order by day`)
      : [];

  const rollup = rollupFor(options);
  const rollupDay = (at: number) => (perDay ? Math.floor((at + offsetMs) / DAY_MS) : 0);
  const fromRollup =
    rollup &&
    (await rolledUp(db, workspaceId, { from, to }, rollup, { ...options, source }, rollupDay));
  const parts: Part[] = fromRollup ?? [];
  const runRows: RunRow[] = [];
  if (!fromRollup) {
    const read = await readJobsByDay(source, { from, to }, async (window) => ({
      rows: await readParts(window),
      runs: await readRuns(window),
    }));
    parts.push(...(await partsOf(read.flatMap((each) => each.rows))));
    for (const each of read) runRows.push(...each.runs);
  }
  const types = by === "job_type" ? await readJobTypeSources(db, workspaceId) : null;
  const access = by === "job_type" ? await aiAccess(db, workspaceId, "job_type", now) : null;

  // A group's key and what its row shows, from its cut's columns (or, for the provider and runner
  // cuts, the runner environment).
  type Meta = Omit<BreakdownRow, keyof BreakdownCounts>;
  const envs = new Map<string, Environment>();
  type Runner = { labels: string[]; os: JobOs; env?: Environment };
  const metaOf = (values: Dims, runner?: Runner): [string, Meta] => {
    const env = runner?.env;
    const text = (i: number) => (values[i] === null ? null : String(values[i]));
    switch (by) {
      case "workflow":
        return [
          `${values[0]}\0${values[1] ?? ""}`,
          { key: text(1) ?? "(unnamed)", repository: String(values[0]), workflow: text(1) },
        ];
      case "job": {
        const name = String(values[2]);
        const job = matrixName(name) ?? name;
        return [
          `${values[0]}\0${values[1] ?? ""}\0${job}`,
          { key: job, repository: String(values[0]), workflow: text(1) },
        ];
      }
      case "agent": {
        const key = runAgent(text(0), text(1))?.id ?? "none";
        return [key, { key }];
      }
      case "job_type": {
        const key = types?.(Number(values[0]), text(1), String(values[2])).type ?? "unknown";
        return [key, { key }];
      }
      case "provider": {
        const key = providerOfEnvironment(env!.key, isCatalogProvider);
        return [key, { key }];
      }
      case "os": {
        const key = runner!.os;
        return [key, { key }];
      }
      case "runner":
        envs.set(env!.key, envs.get(env!.key) ?? env!);
        return [env!.key, { key: env!.key }];
      default: {
        const key = text(0) ?? "(none)";
        return [key, { key }];
      }
    }
  };

  type Group = { meta: Meta; sums: Sums; days: Sums[] | null; runs: Set<number> };
  const groups = new Map<string, Group>();
  const total = emptySums();
  const groupFor = ([key, meta]: [string, Meta]) => {
    let group = groups.get(key);
    if (!group) {
      group = {
        meta,
        sums: emptySums(),
        days: perDay ? Array.from({ length: dayCount }, emptySums) : null,
        runs: new Set(),
      };
      groups.set(key, group);
    }
    return group;
  };
  const dayOf = (group: Group, value: number) => group.days?.[Number(value) - firstDay];

  // Label sets repeat across many groups: read each once.
  const runners = new Map<string, Runner>();
  const runnerOf = (part: Part) => {
    const id = `${part.labels}\0${part.runnerGroupName ?? ""}\0${part.machineId ?? ""}`;
    let found = runners.get(id);
    if (!found) {
      const labels = JSON.parse(part.labels) as string[];
      found = {
        labels,
        os: jobOs(labels),
        env: byRunner ? environmentFor(labels, part.runnerGroupName, part.machineId) : undefined,
      };
      runners.set(id, found);
    }
    return found;
  };

  const billedOn = billedMinutesReader();
  // Jobs with no names to group them by: counted in the total and in `rest`.
  const unnamed = emptySums();
  for (const part of parts) {
    const runner = runnerOf(part);
    const { labels } = runner;
    const { runnerGroupName, isPrivate, jobs, runMs, failures, runnerFailures } = part;
    const billedMinutes = billedOn(labels, runnerGroupName, runMs, part.billed);
    const pricedAt = prices.at(prices.of(part.at));
    const sums: Sums = {
      runs: part.runs ?? 0,
      jobs,
      minutes: runMs / 60_000,
      billedMinutes,
      cost: billedMinutes * minuteRate(book, labels, runnerGroupName, isPrivate, pricedAt),
      failures,
      runnerFailures,
      waitMs: part.waitMs,
      waits: part.waits,
    };
    addSums(total, sums);
    // A job type can still say it doesn't know.
    if (!part.dims && by !== "job_type") {
      addSums(unnamed, sums);
      continue;
    }
    const group = groupFor(part.dims ? metaOf(part.dims, runner) : ["unknown", { key: "unknown" }]);
    addSums(group.sums, sums);
    const bucket = dayOf(group, part.day);
    if (bucket) addSums(bucket, sums);
  }
  // Only run-level cuts read from job_timing, which never need the environment. Oldest first: a run
  // counts once, on the first day its jobs finished.
  for (const row of runRows) {
    const group = groupFor(metaOf(dims(row, columns.length)));
    const run = Number(row.run);
    if (group.runs.has(run)) continue;
    group.runs.add(run);
    group.sums.runs += 1;
    total.runs += 1;
    const bucket = dayOf(group, row.day);
    if (bucket) bucket.runs += 1;
  }

  await nameMachines(db, workspaceId, envs);
  // Ties go by key, or the rows past `limit` would depend on the order the jobs were read in.
  const sorted = [...groups.values()].sort(
    (a, b) =>
      b.sums[sort] - a.sums[sort] ||
      b.sums.minutes - a.sums.minutes ||
      a.meta.key.localeCompare(b.meta.key),
  );
  const shown = sorted.slice(0, limit);
  const left = sorted.slice(shown.length);
  const rest = unnamed;
  for (const group of left) addSums(rest, group.sums);

  return {
    by,
    from,
    to,
    ...(perDay && {
      days: Array.from({ length: dayCount }, (_, i) =>
        new Date((firstDay + i) * DAY_MS).toISOString().slice(0, 10),
      ),
    }),
    total: counts(total, runLevel),
    rows: shown.map(({ meta, sums, days }) => {
      const env = by === "runner" ? envs.get(meta.key) : undefined;
      return {
        ...meta,
        ...(env && { label: env.label, detail: env.detail }),
        ...counts(sums, runLevel),
        ...(days && {
          perDay: {
            minutes: days.map((d) => tenths(d.minutes)),
            jobs: days.map((d) => d.jobs),
            ...(runLevel && { runs: days.map((d) => d.runs) }),
          },
        }),
      };
    }),
    rest: rest.jobs ? { ...counts(rest, runLevel), rows: Math.max(1, left.length) } : null,
    ...(by === "job_type" && { ai: access !== null }),
  };
}

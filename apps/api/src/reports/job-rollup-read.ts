/**
 * Reads the shared job rollup (src/ingest/job-rollup.ts) for a range, whatever state it's in. What
 * the rollup has built is read from its tables; the rest is built from job_timing the way the
 * rollup would build it, so a reader gets one row shape and never combines the two itself:
 *
 * - the hours or days after the installation's watermark, which is most of the range while the
 *   rollup backfills, and only the last hour or day once it's caught up;
 * - days marked dirty that the rollup hasn't built again yet. The Overview's readers (readRanHours and
 *   readJobSpend) take a few of those as they were built (overviewMarks).
 *
 * Hours older than JOB_ROLLUP_HOURLY_DAYS come from job_rollup_day, a UTC day a row.
 *
 * Those rows are whole hours. settledJobRollup and settledJobDetail hold to the millisecond the jobs a
 * query over job_timing would: the hours or days a window starts or ends inside, and those the rollup
 * can still build again, are built from job_timing. A report that sums in SQL splits the two itself, by
 * unsettledStretches (src/reports/routed-jobs.ts).
 */
import type { Environment } from "@relayrunner/api-types";
import { providerOfEnvironment } from "@relayrunner/providers";
import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type Db, schema } from "../db/index.ts";
import { numbersIn } from "../db/values.ts";
import { COUNTED, DETAIL, jobDetailRows, type JobDetailRow } from "../ingest/job-detail.ts";
import {
  DAILY,
  HOURLY,
  JOB_ROLLUP_HOURLY_DAYS,
  jobRollupRows,
  type JobRollupRow,
} from "../ingest/job-rollup.ts";
import { ROLLUP_REBUILD_HOURS, SAFETY_NET_DAYS } from "../ingest/job-rollup-dirty.ts";
import { labelsOf, type Level, selectRows } from "../ingest/job-rollup-rows.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import { environmentFor, MACHINE } from "./environments.ts";
import type { JobSource } from "./job-source.ts";
import { BILLED_MINUTES, DURATION_MS, finishedIn, groupLabels, matrixName } from "./job-sql.ts";
import { repoPrivacy } from "./repo-privacy.ts";
import type { Window } from "./report-window.ts";

const state = schema.jobRollupState;

export interface Watermarks {
  // Every hour before this is built; every UTC day of job_detail_day before `detail`.
  hours: number;
  detail: number;
  // Days built before the jobs in them changed, still to build again.
  dirty: Set<number>;
}

async function watermarks(db: Db, installationId: number): Promise<Watermarks> {
  const [row] = await db
    .select({
      builtThrough: sql<number>`${state.builtThrough}`,
      detailBuiltThrough: sql<number | null>`${state.detailBuiltThrough}`,
      dirtyDays: state.dirtyDays,
    })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  // Nothing built yet: every row comes from job_timing.
  if (!row) return { hours: -Infinity, detail: -Infinity, dirty: new Set() };
  return {
    hours: Number(row.builtThrough),
    detail: Number(row.detailBuiltThrough ?? -Infinity),
    dirty: new Set(row.dirtyDays),
  };
}

/**
 * The stretches of [from, to) to build from job_timing: from the watermark on, and each dirty day
 * before it.
 */
function rawStretches(from: number, to: number, through: number, dirty: Set<number>) {
  const stretches: [number, number][] = [];
  for (const day of [...dirty].sort((a, b) => a - b)) {
    const start = Math.max(from, day);
    const end = Math.min(to, through, day + DAY_MS);
    if (start < end) stretches.push([start, end]);
  }
  if (Math.max(from, through) < to) stretches.push([Math.max(from, through), to]);
  return stretches;
}

/**
 * Where the Overview's readers find an installation's jobs. Days marked dirty are read as they were
 * built while there are no more of them than the daily safety net marks: the rollup builds one again
 * each hour, so a correction is at most a few hours late, and most marked days haven't changed. More
 * than that is imported history or a machine's past jobs, which are read from job_timing meanwhile.
 */
export async function overviewMarks(db: Db, installationId: number): Promise<Watermarks> {
  const marks = await watermarks(db, installationId);
  return marks.dirty.size > SAFETY_NET_DAYS ? marks : { ...marks, dirty: new Set() };
}

const RAN_FIELDS = [
  "runner",
  "labels",
  "runnerGroupName",
  "provider",
  "public",
  "jobs",
  "failed",
  "runMs",
  "roundedMinutes",
  "costMicros",
  "unpricedMinutes",
  "okRunHist",
  "waitHist",
] as const;

/** Jobs that ran in the hour `at`, or in the UTC day `at` when `wholeDay`. */
export type RanRow = Pick<JobRollupRow, (typeof RAN_FIELDS)[number] | "at"> & {
  wholeDay: boolean;
};

/**
 * The installation's rollup rows of jobs a runner ran that finished in [from, to). `from` is taken
 * to its hour; past JOB_ROLLUP_HOURLY_DAYS, rows are whole UTC days, taken when most of the day is in
 * the range. Single jobs are read from `source`.
 */
export async function readRanHours(
  db: Db,
  installationId: number,
  { hours: through, dirty }: Watermarks,
  { from, to }: Window,
  now: number,
  source: JobSource,
): Promise<RanRow[]> {
  const start = Math.floor(from / HOUR_MS) * HOUR_MS;
  const built = Math.min(to, through);
  const cutoff = utcDay(now) - JOB_ROLLUP_HOURLY_DAYS * DAY_MS;
  const saved = (level: Level<JobRollupRow>, ran: SQLiteColumn, a: number, b: number) =>
    a < b
      ? selectRows(db, level, installationId, a, b, { where: sql`${ran} = 1`, fields: RAN_FIELDS })
      : [];
  const unbuilt = async () => {
    const rows: JobRollupRow[] = [];
    for (const [a, b] of rawStretches(start, to, through, dirty))
      rows.push(...(await jobRollupRows(db, installationId, a, b, source)));
    return rows.filter((row) => row.ran === 1);
  };
  const [hourRows, dayRows, rawRows] = await Promise.all([
    saved(HOURLY, schema.jobRollupHour.ran, start, built),
    saved(DAILY, schema.jobRollupDay.ran, utcDay(start + DAY_MS / 2), Math.min(built, cutoff)),
    unbuilt(),
  ]);
  // A day compaction has moved, or is moving, is read from job_rollup_day alone.
  const compacted = new Set(dayRows.map((row) => row.at));
  return [
    ...dayRows.filter((row) => !dirty.has(row.at)).map((row) => ({ ...row, wholeDay: true })),
    ...hourRows
      .filter((row) => !compacted.has(utcDay(row.at)) && !dirty.has(utcDay(row.at)))
      .map((row) => ({ ...row, wholeDay: false })),
    ...rawRows.map((row) => ({ ...row, wholeDay: false })),
  ];
}

/**
 * The stretches from `from` on whose jobs a reader takes from job_timing for exact totals, as
 * disjoint [start, end) pairs in order; job_rollup_hour holds every other hour whole. They are the
 * hours the rollup hasn't built or will build again (a job can finish in one and be recorded after
 * it was built), its dirty days, and the hours that `edges` (where the reader's windows start and
 * end) fall inside.
 */
export async function unsettledStretches(
  db: Db,
  installationId: number,
  from: number,
  edges: number[],
) {
  const { hours, dirty } = await watermarks(db, installationId);
  return stretchesAround(from, edges, HOUR_MS, settledHours(hours), dirty);
}

// The hours a run of the rollup won't build again.
const settledHours = (through: number) => through - ROLLUP_REBUILD_HOURS * HOUR_MS;

// rawStretches from `from` on, with the units (hours or UTC days) that `edges` fall inside, merged.
function stretchesAround(
  from: number,
  edges: number[],
  unitMs: number,
  through: number,
  dirty: Set<number>,
) {
  const stretches = rawStretches(from, Number.MAX_SAFE_INTEGER, through, dirty);
  for (const edge of edges) {
    const start = edge - (edge % unitMs);
    if (start !== edge && start >= from) stretches.push([start, start + unitMs]);
  }
  const merged: [number, number][] = [];
  for (const [start, end] of stretches.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// The rows of a level for exactly the jobs that finished in the window: the units it holds whole, and
// `build`'s rows for the stretches it doesn't. A unit the window starts inside is timed at its start.
async function settledRows<R extends { at: number }>(
  { from, to }: Window,
  unitMs: number,
  stretches: [number, number][],
  saved: (from: number, to: number) => Promise<R[]>,
  build: (from: number, to: number) => Promise<R[]>,
): Promise<R[]> {
  const start = from - (from % unitMs);
  const unsettled = (at: number) => stretches.some(([a, b]) => at >= a && at < b);
  // The last stretch runs on past the window: the table holds nothing settled from its start on.
  const settledTo = Math.min(to, stretches.at(-1)?.[0] ?? to);
  const rows = (start < settledTo ? await saved(start, settledTo) : []).filter(
    (row) => !unsettled(row.at),
  );
  // One after another, so webhooks get in between.
  for (const [a, b] of stretches) {
    const part = { from: Math.max(a, from), to: Math.min(b, to) };
    if (part.from >= part.to) continue;
    for (const row of await build(part.from, part.to))
      rows.push({ ...row, at: Math.max(row.at, part.from) });
  }
  return rows;
}

/**
 * One installation's rollup rows, an hour each, for exactly the jobs that finished in the window,
 * every `ran` and step. The window starts within JOB_ROLLUP_HOURLY_DAYS. Single jobs are read from
 * `source`, D1 when there is none. With `fields`, read only those columns and the hour from saved rows.
 */
export async function settledJobRollup<K extends keyof JobRollupRow = keyof JobRollupRow>(
  db: Db,
  installationId: number,
  window: Window,
  source?: JobSource,
  fields?: readonly K[],
) {
  const { hours, dirty } = await watermarks(db, installationId);
  const { from, to } = window;
  const start = from - (from % HOUR_MS);
  const stretches = stretchesAround(start, [from, to], HOUR_MS, settledHours(hours), dirty);
  const saved = (a: number, b: number) =>
    fields
      ? selectRows(db, HOURLY, installationId, a, b, { fields })
      : selectRows(db, HOURLY, installationId, a, b);
  return settledRows<Pick<JobRollupRow, K | "at">>(window, HOUR_MS, stretches, saved, (a, b) =>
    jobRollupRows(db, installationId, a, b, source),
  );
}

/**
 * One installation's job_detail_day rows, a UTC day each, for exactly the jobs that finished in the
 * window. A day's least busy jobs can be in rows with repository 0 and no names (capRows). With
 * `runs`, every row has its runs: a day built without them is read from job_timing. With `workflow`,
 * only that workflow's rows and the ones without names. Single jobs are read from `source`, D1 when
 * there is none.
 */
export async function settledJobDetail(
  db: Db,
  installationId: number,
  window: Window,
  {
    runs = false,
    workflow,
    source,
  }: { runs?: boolean; workflow?: string; source?: JobSource } = {},
) {
  const { detail, dirty } = await watermarks(db, installationId);
  const { from, to } = window;
  const stretches = stretchesAround(utcDay(from), [from, to], DAY_MS, detail, dirty);
  const asked = (row: JobDetailRow) => !workflow || !row.repositoryId || row.workflow === workflow;
  const build = async (a: number, b: number) =>
    (await jobDetailRows(db, installationId, a, b, { runsSince: from, source })).filter(asked);
  const { workflow: named, repositoryId } = schema.jobDetailDay;
  // As `asked` decides it, so D1 doesn't send every workflow's rows.
  const where = workflow ? sql`(${named} = ${workflow} or ${repositoryId} = 0)` : undefined;
  const saved = (a: number, b: number) => selectRows(db, DETAIL, installationId, a, b, { where });
  const rows = await settledRows(window, DAY_MS, stretches, saved, build);
  if (!runs) return rows;
  const unfilled = new Set(rows.filter((row) => row.runs === null).map((row) => row.at));
  const filled = rows.filter((row) => !unfilled.has(row.at));
  for (const day of unfilled) filled.push(...(await build(day, day + DAY_MS)));
  return filled;
}

/** The installation a workspace's jobs are on, or null when it has none. */
export async function installationOf(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ id: schema.workspace.installationId })
    .from(schema.workspace)
    .where(sql`${schema.workspace.id} = ${workspaceId}`);
  return row?.id ?? null;
}

/** What ran a rollup row's jobs, from the row's sample of their labels. */
export interface RowRunner {
  labels: string[];
  runnerGroupName: string | null;
  machineId: string | null;
  env: Environment;
  provider: string;
}

/** Reads rollup rows' runners. Label sets repeat across rows, so each is read once. */
export function rowRunners() {
  const seen = new Map<string, RowRunner>();
  return (row: Pick<JobRollupRow, "runner" | "labels" | "runnerGroupName">): RowRunner => {
    const id = `${row.runner}\0${row.labels}\0${row.runnerGroupName}`;
    let runner = seen.get(id);
    if (!runner) {
      const labels = labelsOf(row.labels);
      const runnerGroupName = row.runnerGroupName || null;
      const machineId = row.runner.startsWith(MACHINE) ? row.runner.slice(MACHINE.length) : null;
      const env = environmentFor(labels, runnerGroupName, machineId);
      const provider = providerOfEnvironment(env.key, isCatalogProvider);
      runner = { labels, runnerGroupName, machineId, env, provider };
      seen.set(id, runner);
    }
    return runner;
  };
}

/** Some of one job's runs in a range, with what they cost. */
export interface JobSpendRow {
  repositoryId: number;
  repository: string;
  workflow: string;
  // Without a matrix leg's values.
  job: string;
  jobs: number;
  runMs: number;
  costMicros: number;
  roundedMinutes: number;
  // Minutes of runs with no stored cost, to price from the fields below. Those are only filled in
  // when there are some.
  unpricedMinutes: number;
  // The UTC day.
  at: number;
  runner: string;
  provider: string;
  public: number;
  labels: string;
  runnerGroupName: string;
}

/**
 * What the installation's jobs that finished in [from, to) cost, by job. Counts whole UTC days: those
 * most of which are in the range, through the day `to` falls in. Leaves out the least busy jobs of a
 * day past job_detail_day's cap, which it holds without names.
 */
export async function readJobSpend(
  db: Db,
  installationId: number,
  { detail: through, dirty }: Watermarks,
  { from, to }: Window,
  source: JobSource,
): Promise<JobSpendRow[]> {
  const start = utcDay(from + DAY_MS / 2);
  // Built days most of which are before `to`.
  const built = Math.min(through, utcDay(to - DAY_MS / 2) + DAY_MS);
  const unbuilt = async () => {
    const rows: JobSpendRow[] = [];
    for (const [a, b] of rawStretches(start, to, through, dirty))
      rows.push(...(await unbuiltJobSpend(db, source, { from: a, to: b })));
    return rows;
  };
  const [saved, raw] = await Promise.all([
    start < built ? savedJobSpend(db, installationId, { from: start, to: built }, dirty) : [],
    unbuilt(),
  ]);
  return [...saved, ...raw];
}

function savedJobSpend(
  db: Db,
  installationId: number,
  { from, to }: Window,
  dirty: Set<number>,
): Promise<JobSpendRow[]> {
  const d = schema.jobDetailDay;
  const ifUnpriced = (value: SQL | SQLiteColumn, none: SQL) =>
    sql`case when ${d.unpricedMinutes} > 0 then ${value} else ${none} end`;
  const none = sql`''`;
  return db.all<JobSpendRow>(sql`
    select ${d.repositoryId} as "repositoryId", ${d.workflow} as workflow, ${d.job} as job,
      ${ifUnpriced(d.day, sql`0`)} as at, ${ifUnpriced(d.runner, none)} as runner,
      ${ifUnpriced(d.provider, none)} as provider, ${ifUnpriced(d.public, sql`0`)} as public,
      ${ifUnpriced(d.labels, none)} as labels,
      ${ifUnpriced(d.runnerGroupName, none)} as "runnerGroupName",
      min(${d.repository}) as repository, sum(${d.jobs}) as jobs, sum(${d.runMs}) as "runMs",
      sum(${d.costMicros}) as "costMicros", sum(${d.roundedMinutes}) as "roundedMinutes",
      sum(${d.unpricedMinutes}) as "unpricedMinutes"
    from ${d}
    where ${d.installationId} = ${installationId} and ${d.day} >= ${from} and ${d.day} < ${to}
      and not (${d.repositoryId} = 0 and ${d.job} = '')
      and ${d.day} not in ${numbersIn(JSON.stringify([...dirty]))}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
}

async function unbuiltJobSpend(db: Db, source: JobSource, window: Window): Promise<JobSpendRow[]> {
  const t = schema.jobTiming;
  // A few days at a time when there are many jobs, so webhooks and picks get in between.
  const parts = await readJobsByDay(source, window, (part) =>
    source.all<
      Omit<JobSpendRow, "job" | "runner" | "public"> & { name: string; machineId: string }
    >(
      sql`
      select ${t.repositoryId} as "repositoryId",
        coalesce(${t.workflowName}, '') as workflow,
        ${t.name} as name,
        ${groupLabels()} as labels,
        coalesce(${t.runnerGroupName}, '') as "runnerGroupName",
        coalesce(${t.machineId}, '') as "machineId",
        coalesce(${t.provider}, '') as provider,
        ${t.completedAt} - ${t.completedAt} % ${sql.raw(String(DAY_MS))} as at,
        min(${t.repositoryFullName}) as repository,
        count(*) as jobs,
        sum(${DURATION_MS}) as "runMs",
        sum(${BILLED_MINUTES}) as "roundedMinutes",
        coalesce(sum(${t.costMicros}), 0) as "costMicros",
        sum(case when ${t.costMicros} is null then ${BILLED_MINUTES} else 0 end) as "unpricedMinutes"
      from ${t}
      where ${finishedIn(source.owner, part)} and ${COUNTED}
      group by 1, 2, 3, 4, 5, 6, 7, 8, ${t.costMicros} is null`,
    ),
  );
  const groups = parts.flat();
  const privacy = await repoPrivacy(
    db,
    groups.map((group) => Number(group.repositoryId)),
  );
  return groups.map((group) => {
    const labels = labelsOf(group.labels);
    const repositoryId = Number(group.repositoryId);
    return {
      repositoryId,
      repository: group.repository,
      workflow: group.workflow,
      job: matrixName(group.name) ?? group.name,
      jobs: Number(group.jobs),
      runMs: Number(group.runMs),
      costMicros: Number(group.costMicros),
      roundedMinutes: Number(group.roundedMinutes),
      unpricedMinutes: Number(group.unpricedMinutes),
      at: Number(group.at),
      runner: environmentFor(labels, group.runnerGroupName || null, group.machineId || null).key,
      provider: group.provider,
      public: privacy.get(repositoryId) === false ? 1 : 0,
      // Postgres spaces a list its own way.
      labels: JSON.stringify(labels),
      runnerGroupName: group.runnerGroupName,
    };
  });
}

/**
 * The oldest moment an installation's rollup has jobs for: job_timing's retention, or further back
 * once job_rollup_day holds older days. A trend before it would compare with jobs that are gone.
 */
export async function rollupReachesBack(db: Db, installationId: number, now = Date.now()) {
  const [row] = await db.all<{ day: number | null; hour: number | null }>(sql`
    select
      (select min(${schema.jobRollupDay.day}) from ${schema.jobRollupDay}
        where ${schema.jobRollupDay.installationId} = ${installationId}) as day,
      (select min(${schema.jobRollupHour.hour}) from ${schema.jobRollupHour}
        where ${schema.jobRollupHour.installationId} = ${installationId}) as hour`);
  const held = [row?.day, row?.hour].filter((at) => at != null).map(Number);
  return Math.min(now - RAW_RETENTION_DAYS * DAY_MS, ...held);
}
